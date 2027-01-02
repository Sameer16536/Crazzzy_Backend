import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { createError } from '../middlewares/errorMiddleware';
import { appCache, CACHE_TAGS } from '../utils/cache';
import {
  getEffectiveBuilderConfig,
  resolvePrintZones,
  validateBuilderConfiguration,
} from '../services/builder/builderValidationService';
import { calculateBuilderQuote } from '../services/builder/builderPricingService';
import { validateAndAnalyzeCustomUpload, fitArtworkToPrintZone, sharpenUploadedArtwork } from '../services/builder/uploadValidationService';
import { storePreviewAsset, storeProductionAsset } from '../services/builder/storageService';

function getGuestToken(req: Request): string | null {
  const token = (req.headers['x-guest-token'] as string) || (req.body?.guestToken as string) || null;
  return token ? token.slice(0, 100) : null;
}

/**
 * GET /api/builder/bootstrap
 * Fetches customizable T-shirt products, mockups, colors, sizes, variants, print zones, and rules.
 */
export async function getBuilderBootstrap(req: Request, res: Response, next: NextFunction) {
  try {
    const productSlugOrId = req.query.product as string | undefined;
    const cacheKey = `builder:bootstrap:${productSlugOrId || 'default'}`;
    const cached = appCache.get(cacheKey);
    if (cached) return res.json(cached);

    const [products, colors, sizes, printZones, globalConfig] = await Promise.all([
      prisma.product.findMany({
        where: { isActive: true, isCustomizable: true },
        include: {
          builderMockups: { where: { isActive: true } },
          builderVariants: { where: { isActive: true } },
          builderConfig: true,
        },
        orderBy: [{ isFeatured: 'desc' }, { id: 'asc' }],
      }),
      prisma.builderColor.findMany({
        where: { isActive: true },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      }),
      prisma.builderSize.findMany({
        where: { isActive: true },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      }),
      prisma.printZone.findMany({
        where: { isActive: true },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      }),
      getEffectiveBuilderConfig(),
    ]);

    const formattedProducts = products.map((p) => ({
      id: p.id,
      title: p.title,
      slug: p.slug,
      description: p.description,
      basePrice: Number(p.price),
      originalPrice: p.originalPrice ? Number(p.originalPrice) : null,
      imageUrl: p.imageUrl,
      mockups: p.builderMockups,
      variants: p.builderVariants.map((v) => ({
        ...v,
        additionalPrice: Number(v.additionalPrice),
      })),
      config: p.builderConfig
        ? {
            ...p.builderConfig,
            customUploadPrice: Number(p.builderConfig.customUploadPrice),
            customLogoUploadPrice: Number((p.builderConfig as any).customLogoUploadPrice ?? 70),
            customTextPrice: Number((p.builderConfig as any).customTextPrice ?? 49),
            frontPlacementFee: Number(p.builderConfig.frontPlacementFee),
            backPlacementFee: Number(p.builderConfig.backPlacementFee),
            twoSidePrintFee: Number((p.builderConfig as any).twoSidePrintFee ?? 100),
          }
        : globalConfig,
    }));

    const payload = {
      success: true,
      data: {
        products: formattedProducts,
        colors,
        sizes,
        printZones: printZones.map((z) => ({
          ...z,
          normX: Number(z.normX),
          normY: Number(z.normY),
          normWidth: Number(z.normWidth),
          normHeight: Number(z.normHeight),
          maxWidthInches: Number(z.maxWidthInches),
          maxHeightInches: Number(z.maxHeightInches),
          preferredWidthInches: z.preferredWidthInches ? Number(z.preferredWidthInches) : null,
          preferredHeightInches: z.preferredHeightInches ? Number(z.preferredHeightInches) : null,
          defaultRotation: Number(z.defaultRotation),
        })),
        globalConfig,
      },
    };

    appCache.set(cacheKey, payload, [CACHE_TAGS.BUILDER_BOOTSTRAP]);
    res.json(payload);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/builder/categories
 * Returns dynamic unlimited-depth design category tree + standalone tags.
 */
export async function getBuilderCategories(req: Request, res: Response, next: NextFunction) {
  try {
    const productIdParam = req.query.productId ? parseInt(req.query.productId as string, 10) : null;
    const cacheKey = `builder:categories:public:${productIdParam || 'all'}`;
    const cached = appCache.get(cacheKey);
    if (cached) return res.json(cached);

    const productRecord =
      productIdParam && !isNaN(productIdParam)
        ? await prisma.product.findUnique({ where: { id: productIdParam }, select: { slug: true } })
        : null;
    const isToteProduct = Boolean(productRecord?.slug.includes('tote'));

    const [categories, tags] = await Promise.all([
      prisma.designCategory.findMany({
        where: { isActive: true, isArchived: false },
        include: {
          _count: { select: { designs: true } },
          defaultTags: { select: { id: true, name: true, slug: true } },
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
      prisma.designTag.findMany({
        where: {
          designs: { some: { design: { isActive: true, isArchived: false } } },
        },
        include: {
          _count: { select: { designs: true } },
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    // Identify Tote Bag subtree so Tote Bag designs stay in their own dedicated section
    const toteRoot = categories.find((c) => c.slug === 'tote-bag-designs');
    const toteIds = new Set<number>();
    if (toteRoot) {
      toteIds.add(toteRoot.id);
      let changed = true;
      while (changed) {
        changed = false;
        for (const c of categories) {
          if (c.parentId && toteIds.has(c.parentId) && !toteIds.has(c.id)) {
            toteIds.add(c.id);
            changed = true;
          }
        }
      }
    }

    const filteredCategories = productIdParam
      ? categories.filter((c) => (isToteProduct ? toteIds.has(c.id) : !toteIds.has(c.id)))
      : categories;

    const nodeMap = new Map<number, any>();
    const roots: any[] = [];

    for (const c of filteredCategories) {
      nodeMap.set(c.id, {
        id: c.id,
        name: c.name,
        slug: c.slug,
        description: c.description,
        thumbnailUrl: c.thumbnailUrl,
        parentId: c.parentId,
        displayOrder: c.displayOrder,
        recommendedAddonIds: c.recommendedAddonIds,
        defaultTags: c.defaultTags,
        designCount: c._count.designs,
        children: [],
      });
    }

    for (const node of nodeMap.values()) {
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    }

    const payload = {
      success: true,
      data: {
        tree: roots,
        flat: Array.from(nodeMap.values()).map(({ children, ...rest }) => rest),
        tags,
      },
    };

    appCache.set(cacheKey, payload, [CACHE_TAGS.BUILDER_CATEGORIES]);
    res.json(payload);
  } catch (err) {
    next(err);
  }
}

/**
 * Helper: collects category ID and all active descendant category IDs.
 */
async function getDescendantCategoryIds(categoryParam: string): Promise<number[]> {
  const all = await prisma.designCategory.findMany({
    where: { isActive: true, isArchived: false },
    select: { id: true, slug: true, parentId: true },
  });

  const isNumeric = /^\d+$/.test(categoryParam);
  const root = all.find((c) => (isNumeric ? c.id === Number(categoryParam) : c.slug === categoryParam));
  if (!root) return [];

  const result = new Set<number>([root.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const cat of all) {
      if (cat.parentId && result.has(cat.parentId) && !result.has(cat.id)) {
        result.add(cat.id);
        changed = true;
      }
    }
  }
  return Array.from(result);
}

/**
 * GET /api/builder/designs
 * Paginated, searchable, filterable, sortable designs endpoint.
 */
export async function getBuilderDesigns(req: Request, res: Response, next: NextFunction) {
  try {
    const cacheKey = `builder:designs:${new URLSearchParams(req.query as Record<string, string>).toString()}`;
    const cached = appCache.get(cacheKey);
    if (cached) return res.json(cached);

    const page = Math.max(1, parseInt((req.query.page as string) || '1', 10));
    const limit = Math.min(60, Math.max(1, parseInt((req.query.limit as string) || '24', 10)));
    const skip = (page - 1) * limit;

    const search = ((req.query.search as string) || '').trim();
    const category = ((req.query.category as string) || '').trim();
    const tag = ((req.query.tag as string) || '').trim();
    const sort = ((req.query.sort as string) || 'recommended').toLowerCase();
    const placementKey = ((req.query.placementKey as string) || '').trim();
    const productId = req.query.productId ? parseInt(req.query.productId as string, 10) : null;
    const colorId = req.query.colorId ? parseInt(req.query.colorId as string, 10) : null;
    const sizeId = req.query.sizeId ? parseInt(req.query.sizeId as string, 10) : null;

    let categoryIds: number[] | null = null;
    if (category) {
      categoryIds = await getDescendantCategoryIds(category);
      if (categoryIds.length === 0) {
        return res.json({
          success: true,
          data: [],
          meta: { page, limit, total: 0, totalPages: 0 },
        });
      }
    }

    const andFilters: Prisma.DesignWhereInput[] = [
      { isActive: true, isArchived: false },
    ];

    // Separate Tote Bag designs from T-Shirt designs while still honoring explicit allowedProductIds
    if (productId && !isNaN(productId)) {
      const targetProd = await prisma.product.findUnique({ where: { id: productId }, select: { slug: true } });
      const toteCatIds = await getDescendantCategoryIds('tote-bag-designs');
      const isToteProd = Boolean(targetProd?.slug.includes('tote'));

      andFilters.push({
        OR: [
          { compatibility: null },
          { compatibility: { allowedProductIds: { isEmpty: true } } },
          { compatibility: { allowedProductIds: { has: productId } } },
        ],
      });

      if (isToteProd) {
        andFilters.push({
          OR: [
            ...(toteCatIds.length ? [{ categories: { some: { categoryId: { in: toteCatIds } } } }] : []),
            { compatibility: { allowedProductIds: { has: productId } } },
          ],
        });
      } else if (toteCatIds.length) {
        andFilters.push({
          OR: [
            { categories: { none: { categoryId: { in: toteCatIds } } } },
            { compatibility: { allowedProductIds: { has: productId } } },
          ],
        });
      }
    }

    if (categoryIds) {
      andFilters.push({
        categories: { some: { categoryId: { in: categoryIds } } },
      });
    }

    if (tag) {
      const cleanTag = tag.replace(/^#/, '').toLowerCase();
      andFilters.push({
        tags: {
          some: {
            tag: {
              OR: [{ slug: cleanTag }, { name: { equals: cleanTag, mode: 'insensitive' } }],
            },
          },
        },
      });
    }

    if (search) {
      andFilters.push({
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { code: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
          { categories: { some: { category: { name: { contains: search, mode: 'insensitive' } } } } },
          { tags: { some: { tag: { name: { contains: search.replace(/^#/, ''), mode: 'insensitive' } } } } },
        ],
      });
    }

    if (placementKey) {
      andFilters.push({
        OR: [
          { compatibility: null },
          { compatibility: { allowedPlacements: { isEmpty: true } } },
          { compatibility: { allowedPlacements: { has: placementKey } } },
        ],
      });
    }

    if (colorId && !isNaN(colorId)) {
      andFilters.push({
        OR: [
          { compatibility: null },
          { compatibility: { allowedColorIds: { isEmpty: true } } },
          { compatibility: { allowedColorIds: { has: colorId } } },
        ],
      });
    }

    if (sizeId && !isNaN(sizeId)) {
      andFilters.push({
        OR: [
          { compatibility: null },
          { compatibility: { allowedSizeIds: { isEmpty: true } } },
          { compatibility: { allowedSizeIds: { has: sizeId } } },
        ],
      });
    }

    const where: Prisma.DesignWhereInput = { AND: andFilters };

    let orderBy: Prisma.DesignOrderByWithRelationInput[] = [
      { manualPriority: 'desc' },
      { isRecommended: 'desc' },
      { trendingScore: 'desc' },
      { id: 'desc' },
    ];

    switch (sort) {
      case 'trending':
        orderBy = [{ isTrending: 'desc' }, { trendingScore: 'desc' }, { manualPriority: 'desc' }, { id: 'desc' }];
        break;
      case 'bestsellers':
        orderBy = [{ isBestSeller: 'desc' }, { bestSellerScore: 'desc' }, { salesCount: 'desc' }, { manualPriority: 'desc' }];
        break;
      case 'popular':
        orderBy = [{ salesCount: 'desc' }, { viewCount: 'desc' }, { manualPriority: 'desc' }];
        break;
      case 'newest':
        orderBy = [{ isNewArrival: 'desc' }, { createdAt: 'desc' }];
        break;
      case 'featured':
        orderBy = [{ isFeatured: 'desc' }, { manualPriority: 'desc' }, { id: 'desc' }];
        break;
      case 'price_asc':
        orderBy = [{ extraPrice: 'asc' }, { id: 'desc' }];
        break;
      case 'price_desc':
        orderBy = [{ extraPrice: 'desc' }, { id: 'desc' }];
        break;
      case 'recommended':
      default:
        orderBy = [{ manualPriority: 'desc' }, { isRecommended: 'desc' }, { isFeatured: 'desc' }, { trendingScore: 'desc' }, { id: 'desc' }];
        break;
    }

    const categoryWhere: Prisma.DesignWhereInput = {
      isActive: true,
      isArchived: false,
      ...(categoryIds ? { categories: { some: { categoryId: { in: categoryIds } } } } : {}),
    };

    const [designs, total, scopedTagRows] = await Promise.all([
      prisma.design.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          assets: { orderBy: { id: 'asc' } },
          categories: { include: { category: { select: { id: true, name: true, slug: true } } } },
          tags: { include: { tag: { select: { id: true, name: true, slug: true } } } },
          compatibility: true,
        },
      }),
      prisma.design.count({ where }),
      prisma.designTagMap.groupBy({
        by: ['tagId'],
        where: { design: categoryWhere },
        _count: { designId: true },
        orderBy: { _count: { designId: 'desc' } },
        take: 18,
      }),
    ]);

    const scopedTagIds = scopedTagRows.map((r) => r.tagId);
    const scopedTags = scopedTagIds.length
      ? await prisma.designTag.findMany({
          where: { id: { in: scopedTagIds } },
          select: { id: true, name: true, slug: true },
        })
      : [];
    const tagCountMap = new Map(scopedTagRows.map((r) => [r.tagId, r._count.designId]));
    const availableTags = scopedTags
      .sort((a, b) => (tagCountMap.get(b.id) || 0) - (tagCountMap.get(a.id) || 0))
      .filter((t) => t.name.length <= 24 && !/test\d*|all\d+/i.test(t.name));

    const formatted = designs.map((d) => ({
      id: d.id,
      code: d.code,
      title: d.title,
      slug: d.slug,
      description: d.description,
      pricingMode: d.pricingMode,
      extraPrice: Number(d.extraPrice),
      isTrending: d.isTrending,
      isBestSeller: d.isBestSeller,
      isNewArrival: d.isNewArrival,
      isFeatured: d.isFeatured,
      isRecommended: d.isRecommended,
      manualPriority: d.manualPriority,
      salesCount: d.salesCount,
      thumbnailUrl: d.assets[0]?.thumbnailUrl || d.assets[0]?.previewUrl || null,
      previewUrl: d.assets[0]?.previewUrl || null,
      assets: d.assets,
      categories: d.categories.map((c) => c.category),
      tags: d.tags.map((t) => t.tag),
      compatibility: d.compatibility,
    }));

    const payload = {
      success: true,
      data: formatted,
      availableTags,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };

    appCache.set(cacheKey, payload, [CACHE_TAGS.BUILDER_DESIGNS]);
    res.json(payload);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/builder/addons/recommendations
 * Evaluates active add-ons and compatibility rules for the current builder state.
 */
export async function getAddonRecommendations(req: Request, res: Response, next: NextFunction) {
  try {
    const productId = req.query.productId ? parseInt(req.query.productId as string, 10) : null;
    const colorId = req.query.colorId ? parseInt(req.query.colorId as string, 10) : null;
    const sizeId = req.query.sizeId ? parseInt(req.query.sizeId as string, 10) : null;
    const designIds = ((req.query.designIds as string) || '')
      .split(',')
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n));
    const categoryIdsParam = ((req.query.categoryIds as string) || '')
      .split(',')
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n));

    // Derive categories from selected designs as well
    const selectedCategoryIds = new Set<number>(categoryIdsParam);
    const boostedAddonIds = new Set<number>();

    if (designIds.length > 0) {
      const designCats = await prisma.designCategoryMap.findMany({
        where: { designId: { in: designIds } },
        include: { category: { select: { id: true, recommendedAddonIds: true } } },
      });
      for (const dc of designCats) {
        selectedCategoryIds.add(dc.categoryId);
        dc.category.recommendedAddonIds.forEach((aid) => boostedAddonIds.add(aid));
      }
    }

    const addons = await prisma.addon.findMany({
      where: { isActive: true },
      include: { rules: { where: { isActive: true } } },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    });

    const recommended = addons
      .map((addon) => {
        // No rules = universally compatible
        let compatible = addon.rules.length === 0;
        let rulePriority = 0;

        for (const rule of addon.rules) {
          if (rule.compatibleProductIds.length && (!productId || !rule.compatibleProductIds.includes(productId))) continue;
          if (rule.compatibleColorIds.length && (!colorId || !rule.compatibleColorIds.includes(colorId))) continue;
          if (rule.compatibleSizeIds.length && (!sizeId || !rule.compatibleSizeIds.includes(sizeId))) continue;
          if (rule.compatibleDesignIds.length && !designIds.some((id) => rule.compatibleDesignIds.includes(id))) continue;
          if (
            rule.compatibleCategoryIds.length &&
            !Array.from(selectedCategoryIds).some((id) => rule.compatibleCategoryIds.includes(id))
          ) {
            continue;
          }
          compatible = true;
          rulePriority = Math.max(rulePriority, rule.priority);
        }

        if (!compatible) return null;

        const isCategoryBoosted = boostedAddonIds.has(addon.id);
        return {
          id: addon.id,
          code: addon.code,
          name: addon.name,
          addonType: addon.addonType,
          description: addon.description,
          price: Number(addon.price),
          defaultPlacementKey: addon.defaultPlacementKey,
          previewUrl: addon.previewUrl,
          widthPx: addon.widthPx,
          heightPx: addon.heightPx,
          score: (isCategoryBoosted ? 100 : 0) + rulePriority,
          compatibilityLabel: isCategoryBoosted
            ? 'Recommended for your design theme'
            : `Fits ${addon.defaultPlacementKey.replace(/_/g, ' ')}`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.score - a.score);

    res.json({ success: true, data: recommended });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/builder/uploads
 * Validates actual file bytes, DPI, print-area compatibility, and saves dual assets.
 */
export async function uploadCustomArtwork(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) {
      throw createError(400, 'No artwork file provided.');
    }

    const productId = parseInt(req.body.productId, 10);
    const sizeId = parseInt(req.body.sizeId, 10);
    const colorId = req.body.colorId ? parseInt(req.body.colorId, 10) : null;
    const placementKey = (req.body.placementKey as string) || 'front_centre';

    const config = await getEffectiveBuilderConfig(isNaN(productId) ? undefined : productId);
    if (!config.customUploadEnabled) {
      throw createError(403, 'Custom artwork uploads are disabled for this product.');
    }

    let zone = { maxWidthInches: 11, maxHeightInches: 14, preferredWidthInches: 9, preferredHeightInches: 12 };
    if (!isNaN(productId) && !isNaN(sizeId)) {
      const zones = await resolvePrintZones(productId, sizeId);
      const matched = zones.find((z) => z.placementKey === placementKey);
      if (matched) zone = matched as any;
    }

    const color = colorId && !isNaN(colorId)
      ? await prisma.builderColor.findUnique({ where: { id: colorId } })
      : null;

    const analysis = await validateAndAnalyzeCustomUpload(
      req.file.buffer,
      {
        allowedUploadMimes: config.allowedUploadMimes,
        maxUploadSizeMb: config.maxUploadSizeMb,
        minDpiWarning: config.minDpiWarning,
        minDpiBlock: config.minDpiBlock,
        maxPixelWidth: config.maxPixelWidth,
        maxPixelHeight: config.maxPixelHeight,
      },
      zone,
      color?.hexCode
    );

    const sharpenMode = String(req.body.sharpen || 'auto').toLowerCase();
    const shouldSharpen =
      sharpenMode === 'always' ||
      (sharpenMode !== 'none' &&
        (analysis.effectiveDpiAtRecommendedSize < 180 || analysis.widthPx < 1600));

    let workingBuffer = req.file.buffer;
    let wasSharpened = false;
    if (shouldSharpen) {
      try {
        workingBuffer = await sharpenUploadedArtwork(req.file.buffer, analysis.mimeType);
        wasSharpened = true;
      } catch {
        workingBuffer = req.file.buffer;
      }
    }

    const userId = req.user?.id || null;
    const guestToken = getGuestToken(req) || (!userId ? crypto.randomUUID() : null);
    const sha256 = crypto.createHash('sha256').update(workingBuffer).digest('hex');

    // Duplicate upload check for same user/guest — reuse existing active upload cleanly
    if (userId || guestToken) {
      const existing = await prisma.customUpload.findFirst({
        where: {
          sha256,
          status: 'ACTIVE',
          ...(userId ? { userId } : { guestToken }),
        },
      });
      if (existing) {
        const fit = fitArtworkToPrintZone(existing.widthPx, existing.heightPx, zone);
        return res.status(200).json({
          success: true,
          reused: true,
          guestToken,
          data: {
            id: existing.id,
            originalFilename: existing.originalFilename,
            previewUrl: existing.previewUrl,
            widthPx: existing.widthPx,
            heightPx: existing.heightPx,
            aspectRatio: Number((existing.widthPx / existing.heightPx).toFixed(4)),
            hasTransparency: existing.hasTransparency,
            hasWhiteBackground: existing.hasWhiteBackground,
            excessivePadding: existing.excessivePadding,
            dominantTone: existing.dominantTone,
            recommendedPhysicalWidthInches: fit.widthInches,
            recommendedPhysicalHeightInches: fit.heightInches,
            effectiveDpiAtRecommendedSize: fit.effectiveDpi,
            wasSharpened,
            warnings: analysis.warnings,
          },
        });
      }
    }

    const [previewAsset, productionAsset] = await Promise.all([
      storePreviewAsset(workingBuffer, 'crazzzy/builder/custom-previews', { maxWidth: 1000 }),
      storeProductionAsset(workingBuffer, req.file.originalname, analysis.mimeType, 'custom-uploads'),
    ]);

    if (!productionAsset.storageKey) {
      throw createError(500, 'Failed to store production asset on Cloudinary.');
    }

    const upload = await prisma.customUpload.create({
      data: {
        userId,
        guestToken,
        originalFilename: req.file.originalname.slice(0, 255),
        mimeType: analysis.mimeType,
        fileSizeBytes: workingBuffer.byteLength,
        widthPx: analysis.widthPx,
        heightPx: analysis.heightPx,
        dpiX: analysis.dpiX,
        dpiY: analysis.dpiY,
        hasTransparency: analysis.hasTransparency,
        hasWhiteBackground: analysis.hasWhiteBackground,
        excessivePadding: analysis.excessivePadding,
        dominantTone: analysis.dominantTone,
        sha256: productionAsset.sha256,
        previewUrl: previewAsset.previewUrl,
        previewPublicId: previewAsset.previewPublicId,
        productionStorageDriver: productionAsset.driver,
        productionStorageKey: productionAsset.storageKey,
        validationWarnings: analysis.warnings as unknown as Prisma.InputJsonValue,
      },
    });

    res.status(201).json({
      success: true,
      guestToken,
      data: {
        id: upload.id,
        originalFilename: upload.originalFilename,
        previewUrl: upload.previewUrl,
        widthPx: upload.widthPx,
        heightPx: upload.heightPx,
        aspectRatio: analysis.aspectRatio,
        hasTransparency: upload.hasTransparency,
        hasWhiteBackground: upload.hasWhiteBackground,
        excessivePadding: upload.excessivePadding,
        dominantTone: upload.dominantTone,
        recommendedPhysicalWidthInches: analysis.recommendedPhysicalWidthInches,
        recommendedPhysicalHeightInches: analysis.recommendedPhysicalHeightInches,
        effectiveDpiAtRecommendedSize: analysis.effectiveDpiAtRecommendedSize,
        wasSharpened,
        warnings: analysis.warnings,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/builder/validate
 */
export async function validateConfiguration(req: Request, res: Response, next: NextFunction) {
  try {
    const validated = await validateBuilderConfiguration({
      ...req.body,
      userId: req.user?.id || null,
      guestToken: getGuestToken(req),
    });

    res.json({
      success: true,
      valid: true,
      printZones: validated.printZones,
      normalizedLayers: validated.normalizedLayers,
      hasCustomUploads: validated.hasCustomUploads,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/builder/quote
 */
export async function quoteConfiguration(req: Request, res: Response, next: NextFunction) {
  try {
    const quote = await calculateBuilderQuote({
      ...req.body,
      allowQuoteWithoutMain: true,
      userId: req.user?.id || null,
      guestToken: getGuestToken(req),
    });

    res.json({
      success: true,
      data: {
        unitPrice: quote.unitPrice,
        quantity: quote.quantity,
        lineTotal: quote.lineTotal,
        basePrice: quote.basePrice,
        variantDelta: quote.variantDelta,
        designsTotal: quote.designsTotal,
        placementFeesTotal: quote.placementFeesTotal,
        addonsTotal: quote.addonsTotal,
        customUploadsTotal: quote.customUploadsTotal,
        breakdown: quote.breakdown,
        layerPrintSpecs: quote.validated.normalizedLayers.map((l) => ({
          placementKey: l.placementKey,
          side: l.side,
          layerType: l.layerType,
          resolvedTitle: l.resolvedTitle,
          ...l.printSpec,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/builder/configurations
 * Saves or updates a validated CustomerConfiguration on the server before cart/checkout.
 */
export async function saveConfiguration(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id || null;
    const guestToken = getGuestToken(req) || (!userId ? crypto.randomUUID() : null);

    const quote = await calculateBuilderQuote({
      ...req.body,
      userId,
      guestToken,
    });

    const { validated } = quote;
    const disclaimerAccepted = Boolean(req.body.disclaimerAccepted);

    if (validated.hasCustomUploads && !disclaimerAccepted) {
      throw createError(400, 'Please accept the custom artwork disclaimer before adding to cart.');
    }

    const configRecord = await prisma.customerConfiguration.create({
      data: {
        userId,
        guestToken,
        productId: validated.product.id,
        colorId: validated.color.id,
        sizeId: validated.size.id,
        builderVariantId: validated.variant.id,
        disclaimerAccepted,
        disclaimerAcceptedAt: disclaimerAccepted ? new Date() : null,
        frontPreviewUrl: req.body.frontPreviewUrl || null,
        backPreviewUrl: req.body.backPreviewUrl || null,
        computedUnitPrice: quote.unitPrice,
        pricingBreakdown: quote.breakdown as unknown as Prisma.InputJsonValue,
        status: 'IN_CART',
        layers: {
          create: validated.normalizedLayers.map((l, idx) => ({
            layerType: l.layerType,
            designId: l.designId || null,
            addonId: l.addonId || null,
            customUploadId: l.customUploadId || null,
            placementKey: l.placementKey,
            side: l.side,
            normX: l.normX,
            normY: l.normY,
            normWidth: l.normWidth,
            normHeight: l.normHeight,
            rotationDeg: l.rotationDeg || 0,
            physicalWidthInches: l.physicalWidthInches,
            physicalHeightInches: l.physicalHeightInches,
            zIndex: idx,
            metadata: (l.metadata || undefined) as Prisma.InputJsonValue | undefined,
          })),
        },
      },
      include: {
        layers: { orderBy: { zIndex: 'asc' } },
      },
    });

    res.status(201).json({
      success: true,
      guestToken,
      data: {
        configurationId: configRecord.id,
        unitPrice: quote.unitPrice,
        breakdown: quote.breakdown,
        productId: validated.product.id,
        productTitle: validated.product.title,
        productSlug: validated.product.slug,
        color: validated.color,
        size: validated.size,
        builderVariantId: validated.variant.id,
        layers: configRecord.layers,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/builder/configurations/:id
 * Restores a previously saved CustomerConfiguration so Cart / Studio can display or re-load it.
 */
export async function getConfigurationById(req: Request, res: Response, next: NextFunction) {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const id = req.params.id as string;
    if (!id || id.length > 100) {
      throw createError(400, 'Invalid configuration ID');
    }

    const config = await prisma.customerConfiguration.findUnique({
      where: { id },
      include: {
        product: {
          select: { id: true, title: true, slug: true },
        },
        color: { select: { id: true, name: true, slug: true, hexCode: true } },
        size: { select: { id: true, name: true, code: true } },
        layers: {
          orderBy: { zIndex: 'asc' },
          include: {
            design: {
              select: {
                id: true,
                title: true,
                code: true,
                pricingMode: true,
                extraPrice: true,
                assets: {
                  take: 1,
                },
              },
            },
            addon: {
              select: { id: true, name: true, addonType: true, price: true, previewUrl: true },
            },
            customUpload: {
              select: { id: true, originalFilename: true, previewUrl: true, widthPx: true, heightPx: true },
            },
          },
        },
      },
    });

    if (!config) {
      throw createError(404, 'Saved customization not found');
    }

    const reqGuestToken = getGuestToken(req);
    if (
      config.userId &&
      req.user?.id !== config.userId &&
      req.user?.role !== 'ADMIN' &&
      (!config.guestToken || reqGuestToken !== config.guestToken)
    ) {
      throw createError(403, 'You do not have permission to view this customization');
    }

    res.json({
      success: true,
      data: {
        id: config.id,
        productId: config.productId,
        colorId: config.colorId,
        sizeId: config.sizeId,
        disclaimerAccepted: config.disclaimerAccepted,
        frontPreviewUrl: config.frontPreviewUrl,
        backPreviewUrl: config.backPreviewUrl,
        computedUnitPrice: Number(config.computedUnitPrice),
        status: config.status,
        product: config.product,
        color: config.color,
        size: config.size,
        layers: config.layers.map((l) => ({
          id: l.id,
          layerType: l.layerType,
          designId: l.designId,
          addonId: l.addonId,
          customUploadId: l.customUploadId,
          placementKey: l.placementKey,
          side: l.side,
          normX: Number(l.normX),
          normY: Number(l.normY),
          normWidth: Number(l.normWidth),
          normHeight: Number(l.normHeight),
          rotationDeg: Number(l.rotationDeg || 0),
          physicalWidthInches: l.physicalWidthInches ? Number(l.physicalWidthInches) : null,
          physicalHeightInches: l.physicalHeightInches ? Number(l.physicalHeightInches) : null,
          metadata: (l.metadata as Record<string, any>) || null,
          design: l.design
            ? {
                ...l.design,
                extraPrice: Number(l.design.extraPrice),
                previewUrl: l.design.assets?.[0]?.previewUrl || null,
                thumbnailUrl: l.design.assets?.[0]?.thumbnailUrl || null,
              }
            : null,
          addon: l.addon
            ? {
                ...l.addon,
                price: Number(l.addon.price),
              }
            : null,
          customUpload: l.customUpload,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PUT /api/builder/configurations/:id
 * Updates an existing saved IN_CART CustomerConfiguration (true editing from Cart).
 */
export async function updateConfigurationById(req: Request, res: Response, next: NextFunction) {
  try {
    const id = req.params.id as string;
    const existing = await prisma.customerConfiguration.findUnique({ where: { id } });
    if (!existing) throw createError(404, 'Saved customization not found');

    const reqGuestToken = getGuestToken(req);
    if (
      existing.userId &&
      req.user?.id !== existing.userId &&
      req.user?.role !== 'ADMIN' &&
      (!existing.guestToken || reqGuestToken !== existing.guestToken)
    ) {
      throw createError(403, 'You do not have permission to edit this customization');
    }

    const userId = req.user?.id || existing.userId || null;
    const guestToken = reqGuestToken || existing.guestToken || (!userId ? crypto.randomUUID() : null);

    const quote = await calculateBuilderQuote({
      ...req.body,
      userId,
      guestToken,
    });

    const { validated } = quote;
    const disclaimerAccepted = Boolean(req.body.disclaimerAccepted);
    if (validated.hasCustomUploads && !disclaimerAccepted) {
      throw createError(400, 'Please accept the custom artwork disclaimer before saving.');
    }

    const updated = await prisma.$transaction(async (tx) => {
      await tx.customerConfigurationLayer.deleteMany({ where: { configurationId: id } });
      return tx.customerConfiguration.update({
        where: { id },
        data: {
          productId: validated.product.id,
          colorId: validated.color.id,
          sizeId: validated.size.id,
          builderVariantId: validated.variant.id,
          disclaimerAccepted,
          disclaimerAcceptedAt: disclaimerAccepted ? new Date() : null,
          frontPreviewUrl: req.body.frontPreviewUrl ?? existing.frontPreviewUrl,
          backPreviewUrl: req.body.backPreviewUrl ?? existing.backPreviewUrl,
          computedUnitPrice: quote.unitPrice,
          pricingBreakdown: quote.breakdown as unknown as Prisma.InputJsonValue,
          layers: {
            create: validated.normalizedLayers.map((l, idx) => ({
              layerType: l.layerType,
              designId: l.designId || null,
              addonId: l.addonId || null,
              customUploadId: l.customUploadId || null,
              placementKey: l.placementKey,
              side: l.side,
              normX: l.normX,
              normY: l.normY,
              normWidth: l.normWidth,
              normHeight: l.normHeight,
              rotationDeg: l.rotationDeg || 0,
              physicalWidthInches: l.physicalWidthInches,
              physicalHeightInches: l.physicalHeightInches,
              zIndex: idx,
              metadata: (l.metadata || undefined) as Prisma.InputJsonValue | undefined,
            })),
          },
        },
        include: { layers: { orderBy: { zIndex: 'asc' } } },
      });
    });

    res.json({
      success: true,
      guestToken,
      data: {
        configurationId: updated.id,
        unitPrice: quote.unitPrice,
        breakdown: quote.breakdown,
        productId: validated.product.id,
        productTitle: validated.product.title,
        productSlug: validated.product.slug,
        color: validated.color,
        size: validated.size,
        builderVariantId: validated.variant.id,
        layers: updated.layers,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/builder/orders/:orderId/approve-production
 */
export async function approveOrderProductionAdjustment(req: Request, res: Response, next: NextFunction) {
  try {
    const orderId = parseInt(req.params.orderId as string, 10);
    const snapshotId = parseInt(req.body.snapshotId, 10);
    if (isNaN(orderId) || isNaN(snapshotId)) throw createError(400, 'Invalid order or snapshot ID');

    const orderItem = await prisma.orderItem.findFirst({
      where: {
        orderId,
        configurationSnapshotId: snapshotId,
        order: { userId: req.user!.id },
      },
    });
    if (!orderItem) throw createError(404, 'Order customization snapshot not found');

    const updated = await prisma.configurationSnapshot.update({
      where: { id: snapshotId },
      data: { customerApprovedAt: new Date() },
    });

    res.json({ success: true, message: 'Production adjustment approved', data: updated });
  } catch (err) {
    next(err);
  }
}
