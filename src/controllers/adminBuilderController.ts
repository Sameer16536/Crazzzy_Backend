import { Request, Response, NextFunction } from 'express';
import slugify from 'slugify';
import sharp from 'sharp';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { createError } from '../middlewares/errorMiddleware';
import { appCache, CACHE_TAGS } from '../utils/cache';
import { removeFile } from '../utils/fileRemover';
import {
  storePreviewAsset,
  storeProductionAsset,
  readProductionAsset,
} from '../services/builder/storageService';
import {
  getUploadStorageStats,
  cleanupCustomUploads,
} from '../services/builder/uploadCleanupService';
import { detectImageSignature } from '../services/builder/uploadValidationService';

function invalidateBuilderCaches() {
  appCache.invalidateTag(CACHE_TAGS.BUILDER_BOOTSTRAP);
  appCache.invalidateTag(CACHE_TAGS.BUILDER_CATEGORIES);
  appCache.invalidateTag(CACHE_TAGS.BUILDER_DESIGNS);
  appCache.invalidateTag(CACHE_TAGS.BUILDER_ADDONS);
  appCache.invalidateTag(CACHE_TAGS.PRODUCTS);
}

function makeSlug(value: string) {
  return slugify(value, { lower: true, strict: true }) || `item-${Date.now()}`;
}

function parseIntArray(val: any): number[] {
  if (!val) return [];
  const arr = typeof val === 'string' ? JSON.parse(val) : val;
  if (!Array.isArray(arr)) return [];
  return arr.map((x) => Number(x)).filter((n) => !isNaN(n));
}

function parseStringArray(val: any): string[] {
  if (!val) return [];
  const arr = typeof val === 'string' ? JSON.parse(val) : val;
  if (!Array.isArray(arr)) return [];
  return arr.map((x) => String(x).trim()).filter(Boolean);
}

// ── 7.1 Products, Mockups & Variants ──────────────────────────────────────────

export async function listAdminBuilderProducts(_req: Request, res: Response, next: NextFunction) {
  try {
    const products = await prisma.product.findMany({
      where: { OR: [{ isCustomizable: true }, { category: { slug: 'custom-tshirts' } }] },
      include: {
        category: true,
        builderMockups: { include: { color: true }, orderBy: { id: 'asc' } },
        builderVariants: { include: { color: true, size: true }, orderBy: { id: 'asc' } },
        builderConfig: true,
      },
      orderBy: { id: 'asc' },
    });
    res.json({ success: true, data: products });
  } catch (err) {
    next(err);
  }
}

export async function createOrUpdateBuilderProduct(req: Request, res: Response, next: NextFunction) {
  try {
    const productId = req.params.id ? parseInt(req.params.id as string, 10) : null;
    const { title, description, price, originalPrice, isActive, isFeatured, categoryId } = req.body;

    if (productId) {
      const updated = await prisma.product.update({
        where: { id: productId },
        data: {
          ...(title !== undefined ? { title: String(title).trim() } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(price !== undefined ? { price: parseFloat(price) } : {}),
          ...(originalPrice !== undefined ? { originalPrice: originalPrice ? parseFloat(originalPrice) : null } : {}),
          ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
          ...(isFeatured !== undefined ? { isFeatured: Boolean(isFeatured) } : {}),
          isCustomizable: true,
        },
      });
      invalidateBuilderCaches();
      return res.json({ success: true, data: updated });
    }

    if (!title || price === undefined) throw createError(422, 'Title and price are required');
    let resolvedCategoryId = categoryId ? parseInt(categoryId, 10) : null;
    if (!resolvedCategoryId) {
      const cat = await prisma.category.upsert({
        where: { slug: 'custom-tshirts' },
        update: {},
        create: { name: 'Custom T-Shirts', slug: 'custom-tshirts', isActive: true },
      });
      resolvedCategoryId = cat.id;
    }

    const baseSlug = makeSlug(title);
    const dup = await prisma.product.findUnique({ where: { slug: baseSlug } });
    const slug = dup ? `${baseSlug}-${Date.now()}` : baseSlug;

    const created = await prisma.product.create({
      data: {
        title: String(title).trim(),
        slug,
        description: description || null,
        price: parseFloat(price),
        originalPrice: originalPrice ? parseFloat(originalPrice) : null,
        stock: 999,
        categoryId: resolvedCategoryId,
        isActive: isActive !== false,
        isFeatured: Boolean(isFeatured),
        isCustomizable: true,
      },
    });
    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: created });
  } catch (err) {
    next(err);
  }
}

export async function upsertBuilderMockup(req: Request, res: Response, next: NextFunction) {
  try {
    const productId = parseInt(req.params.id as string, 10);
    const colorId = parseInt(req.body.colorId, 10);
    const side = String(req.body.side || 'FRONT').toUpperCase();
    if (isNaN(productId) || isNaN(colorId)) throw createError(400, 'Invalid productId or colorId');

    let imageUrl = req.body.imageUrl as string | undefined;
    let publicId: string | null = null;
    let widthPx: number | null = null;
    let heightPx: number | null = null;

    if (req.file) {
      const meta = await sharp(req.file.buffer).metadata();
      widthPx = meta.width || null;
      heightPx = meta.height || null;
      const preview = await storePreviewAsset(req.file.buffer, 'crazzzy/builder/mockups', { maxWidth: 1200 });
      imageUrl = preview.previewUrl;
      publicId = preview.previewPublicId;
    }

    if (!imageUrl) throw createError(400, 'Mockup image file or imageUrl is required');

    const existing = await prisma.builderProductMockup.findUnique({
      where: { productId_colorId_side: { productId, colorId, side } },
    });
    if (existing?.publicId && publicId && existing.publicId !== publicId) {
      await removeFile(existing.publicId).catch(() => {});
    }

    const mockup = await prisma.builderProductMockup.upsert({
      where: { productId_colorId_side: { productId, colorId, side } },
      update: { imageUrl, publicId, widthPx, heightPx, isActive: true },
      create: { productId, colorId, side, imageUrl, publicId, widthPx, heightPx, isActive: true },
    });

    invalidateBuilderCaches();
    res.json({ success: true, data: mockup });
  } catch (err) {
    next(err);
  }
}

export async function deleteBuilderMockup(req: Request, res: Response, next: NextFunction) {
  try {
    const mockupId = parseInt(req.params.mockupId as string, 10);
    const existing = await prisma.builderProductMockup.findUnique({ where: { id: mockupId } });
    if (!existing) throw createError(404, 'Mockup not found');
    if (existing.publicId) await removeFile(existing.publicId).catch(() => {});
    await prisma.builderProductMockup.delete({ where: { id: mockupId } });
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function bulkUpsertBuilderVariants(req: Request, res: Response, next: NextFunction) {
  try {
    const productId = parseInt(req.params.id as string, 10);
    const { variants } = req.body;
    if (!Array.isArray(variants)) throw createError(400, 'variants array required');

    const results = [];
    for (const v of variants) {
      const colorId = parseInt(v.colorId, 10);
      const sizeId = parseInt(v.sizeId, 10);
      if (isNaN(colorId) || isNaN(sizeId)) continue;
      const sku = v.sku || `CRZ-${productId}-${colorId}-${sizeId}`;
      const record = await prisma.builderProductVariant.upsert({
        where: { productId_colorId_sizeId: { productId, colorId, sizeId } },
        update: {
          sku,
          additionalPrice: v.additionalPrice !== undefined ? Number(v.additionalPrice) : 0,
          stock: v.stock !== undefined ? parseInt(v.stock, 10) : 0,
          isActive: v.isActive !== false,
        },
        create: {
          productId,
          colorId,
          sizeId,
          sku,
          additionalPrice: v.additionalPrice !== undefined ? Number(v.additionalPrice) : 0,
          stock: v.stock !== undefined ? parseInt(v.stock, 10) : 0,
          isActive: v.isActive !== false,
        },
      });
      results.push(record);
    }
    invalidateBuilderCaches();
    res.json({ success: true, data: results });
  } catch (err) {
    next(err);
  }
}

// ── 7.4 Colors ────────────────────────────────────────────────────────────────

export async function listAdminColors(_req: Request, res: Response, next: NextFunction) {
  try {
    const colors = await prisma.builderColor.findMany({ orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }] });
    res.json({ success: true, data: colors });
  } catch (err) {
    next(err);
  }
}

export async function createAdminColor(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, hexCode, displayOrder, isActive } = req.body;
    if (!name || !hexCode) throw createError(422, 'name and hexCode are required');
    const slug = makeSlug(name);
    const color = await prisma.builderColor.create({
      data: {
        name: String(name).trim(),
        slug,
        hexCode: String(hexCode).trim(),
        displayOrder: Number(displayOrder || 0),
        isActive: isActive !== false,
      },
    });
    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: color });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminColor(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const { name, hexCode, displayOrder, isActive } = req.body;
    const color = await prisma.builderColor.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim(), slug: makeSlug(name) } : {}),
        ...(hexCode !== undefined ? { hexCode: String(hexCode).trim() } : {}),
        ...(displayOrder !== undefined ? { displayOrder: Number(displayOrder) } : {}),
        ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
      },
    });
    invalidateBuilderCaches();
    res.json({ success: true, data: color });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminColor(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const usedInConfig = await prisma.customerConfiguration.findFirst({ where: { colorId: id } });
    if (usedInConfig) {
      await prisma.builderColor.update({ where: { id }, data: { isActive: false } });
      invalidateBuilderCaches();
      return res.json({ success: true, message: 'Color deactivated to preserve existing configurations' });
    }
    await prisma.builderColor.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// ── 7.5 Sizes ─────────────────────────────────────────────────────────────────

export async function listAdminSizes(_req: Request, res: Response, next: NextFunction) {
  try {
    const sizes = await prisma.builderSize.findMany({ orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }] });
    res.json({ success: true, data: sizes });
  } catch (err) {
    next(err);
  }
}

export async function createAdminSize(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, code, measurements, displayOrder, isActive } = req.body;
    if (!name || !code) throw createError(422, 'name and code are required');
    const size = await prisma.builderSize.create({
      data: {
        name: String(name).trim(),
        code: String(code).trim().toUpperCase(),
        measurements: measurements || undefined,
        displayOrder: Number(displayOrder || 0),
        isActive: isActive !== false,
      },
    });
    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: size });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminSize(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const { name, code, measurements, displayOrder, isActive } = req.body;
    const size = await prisma.builderSize.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(code !== undefined ? { code: String(code).trim().toUpperCase() } : {}),
        ...(measurements !== undefined ? { measurements } : {}),
        ...(displayOrder !== undefined ? { displayOrder: Number(displayOrder) } : {}),
        ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
      },
    });
    invalidateBuilderCaches();
    res.json({ success: true, data: size });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminSize(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const usedInConfig = await prisma.customerConfiguration.findFirst({ where: { sizeId: id } });
    if (usedInConfig) {
      await prisma.builderSize.update({ where: { id }, data: { isActive: false } });
      invalidateBuilderCaches();
      return res.json({ success: true, message: 'Size deactivated to preserve existing configurations' });
    }
    await prisma.builderSize.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// ── 7.2 Design Categories & Tags ──────────────────────────────────────────────

export async function listAdminDesignCategories(_req: Request, res: Response, next: NextFunction) {
  try {
    const [categories, tags] = await Promise.all([
      prisma.designCategory.findMany({
        include: {
          _count: { select: { designs: true, children: true } },
          defaultTags: true,
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
      prisma.designTag.findMany({
        include: { _count: { select: { designs: true } } },
        orderBy: { name: 'asc' },
      }),
    ]);
    res.json({ success: true, data: { categories, tags } });
  } catch (err) {
    next(err);
  }
}

export async function createAdminDesignCategory(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, description, parentId, displayOrder, isActive, recommendedAddonIds, defaultTags } = req.body;
    if (!name) throw createError(422, 'Category name is required');
    const baseSlug = makeSlug(name);
    const dup = await prisma.designCategory.findUnique({ where: { slug: baseSlug } });
    const slug = dup ? `${baseSlug}-${Date.now()}` : baseSlug;

    let thumbnailUrl: string | null = req.body.thumbnailUrl || null;
    let thumbnailPublicId: string | null = null;
    if (req.file) {
      const preview = await storePreviewAsset(req.file.buffer, 'crazzzy/builder/categories', { maxWidth: 400 });
      thumbnailUrl = preview.previewUrl;
      thumbnailPublicId = preview.previewPublicId;
    }

    const tagNames = parseStringArray(defaultTags).map((t) => t.toLowerCase());
    const category = await prisma.designCategory.create({
      data: {
        name: String(name).trim(),
        slug,
        description: description || null,
        thumbnailUrl,
        thumbnailPublicId,
        parentId: parentId ? parseInt(parentId, 10) : null,
        displayOrder: Number(displayOrder || 0),
        isActive: isActive !== 'false' && isActive !== false,
        recommendedAddonIds: parseIntArray(recommendedAddonIds),
        defaultTags: tagNames.length
          ? {
              connectOrCreate: tagNames.map((t) => ({
                where: { slug: makeSlug(t) },
                create: { name: t, slug: makeSlug(t) },
              })),
            }
          : undefined,
      },
      include: { defaultTags: true },
    });

    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: category });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminDesignCategory(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const existing = await prisma.designCategory.findUnique({ where: { id } });
    if (!existing) throw createError(404, 'Category not found');

    const { name, description, parentId, displayOrder, isActive, isArchived, recommendedAddonIds, defaultTags } = req.body;
    if (parentId && parseInt(parentId, 10) === id) {
      throw createError(400, 'Category cannot be its own parent');
    }

    let thumbnailUrl = existing.thumbnailUrl;
    let thumbnailPublicId = existing.thumbnailPublicId;
    if (req.file) {
      if (existing.thumbnailPublicId) await removeFile(existing.thumbnailPublicId).catch(() => {});
      const preview = await storePreviewAsset(req.file.buffer, 'crazzzy/builder/categories', { maxWidth: 400 });
      thumbnailUrl = preview.previewUrl;
      thumbnailPublicId = preview.previewPublicId;
    }

    const tagNames = defaultTags !== undefined ? parseStringArray(defaultTags).map((t) => t.toLowerCase()) : undefined;

    const updated = await prisma.designCategory.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(parentId !== undefined ? { parentId: parentId ? parseInt(parentId, 10) : null } : {}),
        ...(displayOrder !== undefined ? { displayOrder: Number(displayOrder) } : {}),
        ...(isActive !== undefined ? { isActive: isActive !== 'false' && isActive !== false } : {}),
        ...(isArchived !== undefined ? { isArchived: isArchived === 'true' || isArchived === true } : {}),
        ...(recommendedAddonIds !== undefined ? { recommendedAddonIds: parseIntArray(recommendedAddonIds) } : {}),
        thumbnailUrl,
        thumbnailPublicId,
        ...(tagNames !== undefined
          ? {
              defaultTags: {
                set: [],
                connectOrCreate: tagNames.map((t) => ({
                  where: { slug: makeSlug(t) },
                  create: { name: t, slug: makeSlug(t) },
                })),
              },
            }
          : {}),
      },
      include: { defaultTags: true },
    });

    invalidateBuilderCaches();
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

export async function archiveAdminDesignCategory(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const { isArchived = true } = req.body;
    const updated = await prisma.designCategory.update({
      where: { id },
      data: { isArchived: Boolean(isArchived), isActive: !Boolean(isArchived) },
    });
    invalidateBuilderCaches();
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminDesignCategory(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const existing = await prisma.designCategory.findUnique({
      where: { id },
      include: { _count: { select: { designs: true, children: true } } },
    });
    if (!existing) throw createError(404, 'Category not found');

    if (existing._count.children > 0) {
      throw createError(400, 'Cannot delete a category that still has subcategories. Move or delete subcategories first.');
    }

    if (existing._count.designs > 0) {
      // Soft-archive if designs reference it so historical/catalog links remain safe
      await prisma.designCategory.update({
        where: { id },
        data: { isArchived: true, isActive: false },
      });
      invalidateBuilderCaches();
      return res.json({
        success: true,
        archived: true,
        message: `Category has ${existing._count.designs} design(s) and was safely archived instead of deleted.`,
      });
    }

    if (existing.thumbnailPublicId) {
      await removeFile(existing.thumbnailPublicId).catch(() => {});
    }
    await prisma.designCategory.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true, message: 'Category deleted' });
  } catch (err) {
    next(err);
  }
}

export async function reorderAdminDesignCategories(req: Request, res: Response, next: NextFunction) {
  try {
    const { orders } = req.body; // [{ id, displayOrder, parentId? }]
    if (!Array.isArray(orders)) throw createError(400, 'orders array required');
    await prisma.$transaction(
      orders.map((o: any) =>
        prisma.designCategory.update({
          where: { id: Number(o.id) },
          data: {
            displayOrder: Number(o.displayOrder),
            ...(o.parentId !== undefined ? { parentId: o.parentId ? Number(o.parentId) : null } : {}),
          },
        })
      )
    );
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function createAdminDesignTag(req: Request, res: Response, next: NextFunction) {
  try {
    const name = String(req.body.name || '').trim().toLowerCase();
    if (!name) throw createError(422, 'Tag name is required');
    const slug = makeSlug(name);
    const tag = await prisma.designTag.upsert({
      where: { slug },
      update: { name },
      create: { name, slug },
    });
    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: tag });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminDesignTag(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    await prisma.designTag.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// ── 7.3 Designs & Bulk Management ─────────────────────────────────────────────

export async function listAdminDesigns(req: Request, res: Response, next: NextFunction) {
  try {
    const page = Math.max(1, parseInt((req.query.page as string) || '1', 10));
    const limit = Math.min(500, Math.max(1, parseInt((req.query.limit as string) || '100', 10)));
    const skip = (page - 1) * limit;
    const search = ((req.query.search as string) || '').trim();
    const categoryId = req.query.categoryId ? parseInt(req.query.categoryId as string, 10) : null;

    const where: Prisma.DesignWhereInput = {
      ...(req.query.includeArchived === 'true' ? {} : { isArchived: false }),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: 'insensitive' } },
              { code: { contains: search, mode: 'insensitive' } },
              { tags: { some: { tag: { name: { contains: search, mode: 'insensitive' } } } } },
            ],
          }
        : {}),
      ...(categoryId && !isNaN(categoryId)
        ? { categories: { some: { categoryId } } }
        : {}),
    };

    const [designs, total] = await Promise.all([
      prisma.design.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ manualPriority: 'desc' }, { id: 'desc' }],
        include: {
          assets: true,
          categories: { include: { category: true } },
          tags: { include: { tag: true } },
          compatibility: true,
        },
      }),
      prisma.design.count({ where }),
    ]);

    res.json({
      success: true,
      data: designs.map((d) => ({ ...d, extraPrice: Number(d.extraPrice) })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
}

export async function createAdminDesign(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      title,
      code,
      description,
      pricingMode = 'FIXED',
      extraPrice = 0,
      isTrending,
      isBestSeller,
      isNewArrival,
      isFeatured,
      isRecommended,
      manualPriority = 0,
      isActive = true,
      categoryIds,
      tags,
      compatibility,
    } = req.body;

    if (!title) throw createError(422, 'Design title is required');
    if (!req.file && !req.body.previewUrl) {
      throw createError(400, 'Artwork file or previewUrl is required');
    }

    const baseSlug = makeSlug(title);
    const dupSlug = await prisma.design.findUnique({ where: { slug: baseSlug } });
    const slug = dupSlug ? `${baseSlug}-${Date.now()}` : baseSlug;
    const finalCode = (code ? String(code).trim() : `DSG-${Date.now().toString(36).toUpperCase()}`);

    let assetData: any = null;
    if (req.file) {
      const mime = detectImageSignature(req.file.buffer);
      if (!mime) throw createError(400, 'Artwork must be a valid PNG or JPG image.');
      const meta = await sharp(req.file.buffer).metadata();
      const [preview, prod] = await Promise.all([
        storePreviewAsset(req.file.buffer, 'crazzzy/builder/designs', { maxWidth: 1000, generateThumb: true }),
        storeProductionAsset(req.file.buffer, req.file.originalname, mime, 'designs', { allowLargeCatalogRef: true }),
      ]);
      assetData = {
        variantRole: 'DEFAULT',
        previewUrl: preview.previewUrl,
        previewPublicId: preview.previewPublicId,
        thumbnailUrl: preview.thumbnailUrl,
        productionStorageDriver: prod.driver,
        productionStorageKey: prod.storageKey,
        sourceFilename: req.file.originalname,
        widthPx: meta.width || null,
        heightPx: meta.height || null,
        fileSizeBytes: req.file.buffer.byteLength,
        hasTransparency: Boolean(meta.hasAlpha),
        sha256: prod.sha256,
      };
    } else {
      assetData = {
        variantRole: 'DEFAULT',
        previewUrl: req.body.previewUrl,
        thumbnailUrl: req.body.thumbnailUrl || req.body.previewUrl,
        sourceFilename: req.body.sourceFilename || null,
      };
    }

    const parsedCategoryIds = parseIntArray(categoryIds);
    const parsedTags = parseStringArray(tags).map((t) => t.toLowerCase());
    const compatObj = compatibility
      ? typeof compatibility === 'string'
        ? JSON.parse(compatibility)
        : compatibility
      : {};

    const design = await prisma.design.create({
      data: {
        code: finalCode,
        title: String(title).trim(),
        slug,
        description: description || null,
        pricingMode: String(pricingMode),
        extraPrice: Number(extraPrice || 0),
        isTrending: isTrending === 'true' || isTrending === true,
        isBestSeller: isBestSeller === 'true' || isBestSeller === true,
        isNewArrival: isNewArrival === 'true' || isNewArrival === true,
        isFeatured: isFeatured === 'true' || isFeatured === true,
        isRecommended: isRecommended === 'true' || isRecommended === true,
        manualPriority: Number(manualPriority || 0),
        isActive: isActive !== 'false' && isActive !== false,
        assets: { create: assetData },
        categories: parsedCategoryIds.length
          ? { create: parsedCategoryIds.map((categoryId) => ({ categoryId })) }
          : undefined,
        tags: parsedTags.length
          ? {
              create: await Promise.all(
                parsedTags.map(async (tName) => {
                  const tag = await prisma.designTag.upsert({
                    where: { slug: makeSlug(tName) },
                    update: {},
                    create: { name: tName, slug: makeSlug(tName) },
                  });
                  return { tagId: tag.id };
                })
              ),
            }
          : undefined,
        compatibility: {
          create: {
            allowedSides: compatObj.allowedSides || ['FRONT', 'BACK'],
            allowedPlacements: compatObj.allowedPlacements || ['front_centre', 'back_centre'],
            allowedColorIds: compatObj.allowedColorIds || [],
            allowedSizeIds: compatObj.allowedSizeIds || [],
            allowedProductIds: compatObj.allowedProductIds || [],
          },
        },
      },
      include: { assets: true, categories: { include: { category: true } }, tags: { include: { tag: true } }, compatibility: true },
    });

    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: design });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminDesign(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const existing = await prisma.design.findUnique({ where: { id }, include: { assets: true } });
    if (!existing) throw createError(404, 'Design not found');

    const {
      title,
      description,
      pricingMode,
      extraPrice,
      isTrending,
      isBestSeller,
      isNewArrival,
      isFeatured,
      isRecommended,
      manualPriority,
      isActive,
      isArchived,
      categoryIds,
      tags,
      compatibility,
    } = req.body;

    if (req.file) {
      const mime = detectImageSignature(req.file.buffer);
      if (!mime) throw createError(400, 'Artwork must be a valid PNG or JPG image.');
      const meta = await sharp(req.file.buffer).metadata();
      const [preview, prod] = await Promise.all([
        storePreviewAsset(req.file.buffer, 'crazzzy/builder/designs', { maxWidth: 1000, generateThumb: true }),
        storeProductionAsset(req.file.buffer, req.file.originalname, mime, 'designs', { allowLargeCatalogRef: true }),
      ]);
      await prisma.designAsset.create({
        data: {
          designId: id,
          variantRole: 'DEFAULT',
          previewUrl: preview.previewUrl,
          previewPublicId: preview.previewPublicId,
          thumbnailUrl: preview.thumbnailUrl,
          productionStorageDriver: prod.driver,
          productionStorageKey: prod.storageKey,
          sourceFilename: req.file.originalname,
          widthPx: meta.width || null,
          heightPx: meta.height || null,
          fileSizeBytes: req.file.buffer.byteLength,
          hasTransparency: Boolean(meta.hasAlpha),
          sha256: prod.sha256,
        },
      });
    }

    const parsedCategoryIds = categoryIds !== undefined ? parseIntArray(categoryIds) : undefined;
    const parsedTags = tags !== undefined ? parseStringArray(tags).map((t) => t.toLowerCase()) : undefined;
    const compatObj =
      compatibility !== undefined
        ? typeof compatibility === 'string'
          ? JSON.parse(compatibility)
          : compatibility
        : undefined;

    if (parsedCategoryIds !== undefined) {
      await prisma.designCategoryMap.deleteMany({ where: { designId: id } });
      if (parsedCategoryIds.length) {
        await prisma.designCategoryMap.createMany({
          data: parsedCategoryIds.map((categoryId) => ({ designId: id, categoryId })),
          skipDuplicates: true,
        });
      }
    }

    if (parsedTags !== undefined) {
      await prisma.designTagMap.deleteMany({ where: { designId: id } });
      for (const tName of parsedTags) {
        const tag = await prisma.designTag.upsert({
          where: { slug: makeSlug(tName) },
          update: {},
          create: { name: tName, slug: makeSlug(tName) },
        });
        await prisma.designTagMap.create({ data: { designId: id, tagId: tag.id } });
      }
    }

    if (compatObj !== undefined) {
      await prisma.designCompatibility.upsert({
        where: { designId: id },
        update: {
          allowedSides: compatObj.allowedSides || ['FRONT', 'BACK'],
          allowedPlacements: compatObj.allowedPlacements || ['front_centre', 'back_centre'],
          allowedColorIds: compatObj.allowedColorIds || [],
          allowedSizeIds: compatObj.allowedSizeIds || [],
          allowedProductIds: compatObj.allowedProductIds || [],
        },
        create: {
          designId: id,
          allowedSides: compatObj.allowedSides || ['FRONT', 'BACK'],
          allowedPlacements: compatObj.allowedPlacements || ['front_centre', 'back_centre'],
          allowedColorIds: compatObj.allowedColorIds || [],
          allowedSizeIds: compatObj.allowedSizeIds || [],
          allowedProductIds: compatObj.allowedProductIds || [],
        },
      });
    }

    const updated = await prisma.design.update({
      where: { id },
      data: {
        ...(title !== undefined ? { title: String(title).trim() } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(pricingMode !== undefined ? { pricingMode: String(pricingMode) } : {}),
        ...(extraPrice !== undefined ? { extraPrice: Number(extraPrice) } : {}),
        ...(isTrending !== undefined ? { isTrending: isTrending === 'true' || isTrending === true } : {}),
        ...(isBestSeller !== undefined ? { isBestSeller: isBestSeller === 'true' || isBestSeller === true } : {}),
        ...(isNewArrival !== undefined ? { isNewArrival: isNewArrival === 'true' || isNewArrival === true } : {}),
        ...(isFeatured !== undefined ? { isFeatured: isFeatured === 'true' || isFeatured === true } : {}),
        ...(isRecommended !== undefined ? { isRecommended: isRecommended === 'true' || isRecommended === true } : {}),
        ...(manualPriority !== undefined ? { manualPriority: Number(manualPriority) } : {}),
        ...(isActive !== undefined ? { isActive: isActive !== 'false' && isActive !== false } : {}),
        ...(isArchived !== undefined ? { isArchived: isArchived === 'true' || isArchived === true } : {}),
        version: { increment: 1 },
      },
      include: { assets: true, categories: { include: { category: true } }, tags: { include: { tag: true } }, compatibility: true },
    });

    invalidateBuilderCaches();
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/admin/builder/designs/batch-update
 * Allows multi-selecting designs in admin UI to bulk assign categories, tags, pricing, or flags.
 */
export async function batchUpdateDesigns(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      designIds,
      addCategoryIds,
      replaceCategoryIds,
      removeCategoryIds,
      addTags,
      pricingMode,
      extraPrice,
      isTrending,
      isBestSeller,
      isNewArrival,
      isFeatured,
      isRecommended,
      isActive,
      isArchived,
    } = req.body;
    const ids = parseIntArray(designIds);
    if (!ids.length) throw createError(400, 'designIds must be non-empty');

    for (const id of ids) {
      if (Array.isArray(replaceCategoryIds)) {
        await prisma.designCategoryMap.deleteMany({ where: { designId: id } });
        if (replaceCategoryIds.length) {
          await prisma.designCategoryMap.createMany({
            data: parseIntArray(replaceCategoryIds).map((categoryId) => ({ designId: id, categoryId })),
            skipDuplicates: true,
          });
        }
      } else {
        if (Array.isArray(removeCategoryIds) && removeCategoryIds.length) {
          await prisma.designCategoryMap.deleteMany({
            where: { designId: id, categoryId: { in: parseIntArray(removeCategoryIds) } },
          });
        }
        if (Array.isArray(addCategoryIds) && addCategoryIds.length) {
          await prisma.designCategoryMap.createMany({
            data: parseIntArray(addCategoryIds).map((categoryId) => ({ designId: id, categoryId })),
            skipDuplicates: true,
          });
        }
      }

      if (Array.isArray(addTags) && addTags.length) {
        for (const raw of addTags) {
          const tName = String(raw).trim().toLowerCase();
          if (!tName) continue;
          const tag = await prisma.designTag.upsert({
            where: { slug: makeSlug(tName) },
            update: {},
            create: { name: tName, slug: makeSlug(tName) },
          });
          await prisma.designTagMap.upsert({
            where: { designId_tagId: { designId: id, tagId: tag.id } },
            update: {},
            create: { designId: id, tagId: tag.id },
          });
        }
      }
    }

    const scalarData: Prisma.DesignUpdateManyMutationInput = {};
    if (pricingMode !== undefined) scalarData.pricingMode = String(pricingMode);
    if (extraPrice !== undefined) scalarData.extraPrice = Number(extraPrice);
    if (isTrending !== undefined) scalarData.isTrending = Boolean(isTrending);
    if (isBestSeller !== undefined) scalarData.isBestSeller = Boolean(isBestSeller);
    if (isNewArrival !== undefined) scalarData.isNewArrival = Boolean(isNewArrival);
    if (isFeatured !== undefined) scalarData.isFeatured = Boolean(isFeatured);
    if (isRecommended !== undefined) scalarData.isRecommended = Boolean(isRecommended);
    if (isActive !== undefined) scalarData.isActive = Boolean(isActive);
    if (isArchived !== undefined) scalarData.isArchived = Boolean(isArchived);

    if (Object.keys(scalarData).length > 0) {
      await prisma.design.updateMany({ where: { id: { in: ids } }, data: scalarData });
    }

    invalidateBuilderCaches();
    res.json({ success: true, message: `Updated ${ids.length} design(s)` });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminDesign(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const existing = await prisma.design.findUnique({
      where: { id },
      include: { assets: true, _count: { select: { layers: true } } },
    });
    if (!existing) throw createError(404, 'Design not found');

    if (existing._count.layers > 0) {
      await prisma.design.update({
        where: { id },
        data: { isArchived: true, isActive: false },
      });
      invalidateBuilderCaches();
      return res.json({
        success: true,
        archived: true,
        message: 'Design is referenced in saved configurations/orders and has been archived safely.',
      });
    }

    for (const asset of existing.assets) {
      if (asset.previewPublicId) {
        await removeFile(asset.previewPublicId).catch(() => {});
      }
    }

    await prisma.design.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true, message: 'Design deleted permanently' });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/admin/builder/designs/bulk-csv
 * Accepts parsed CSV rows + optional uploaded artwork files mapped by originalname.
 */
export async function bulkCsvImportDesigns(req: Request, res: Response, next: NextFunction) {
  try {
    const rows = typeof req.body.rows === 'string' ? JSON.parse(req.body.rows) : req.body.rows;
    if (!Array.isArray(rows)) throw createError(400, 'rows array required');

    const files = (req.files as Express.Multer.File[]) || [];
    const fileMap = new Map(files.map((f) => [f.originalname.toLowerCase(), f]));

    const results: { filename: string; designId?: number; status: string; error?: string }[] = [];

    for (const row of rows) {
      const filename = String(row.filename || '').trim();
      try {
        const title = String(row.title || filename.replace(/\.[^/.]+$/, '')).trim();
        const code = row.code ? String(row.code).trim() : `DSG-${makeSlug(title).toUpperCase().slice(0, 18)}-${Date.now().toString(36).slice(-4)}`;
        const categorySlugs = String(row.categories || '').split(/[|,;]/).map((s) => s.trim()).filter(Boolean);
        const tagList = String(row.tags || '').split(/[|,;#]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
        const placements = String(row.placements || 'front_centre|back_centre').split(/[|,;]/).map((s) => s.trim()).filter(Boolean);

        const matchedFile = fileMap.get(filename.toLowerCase());
        let assetData: any = null;

        if (matchedFile) {
          const mime = detectImageSignature(matchedFile.buffer);
          if (!mime) throw new Error('Invalid image file signature');
          const meta = await sharp(matchedFile.buffer).metadata();
          const [preview, prod] = await Promise.all([
            storePreviewAsset(matchedFile.buffer, 'crazzzy/builder/designs', { maxWidth: 1000, generateThumb: true }),
            storeProductionAsset(matchedFile.buffer, matchedFile.originalname, mime, 'designs', { allowLargeCatalogRef: true }),
          ]);
          assetData = {
            variantRole: 'DEFAULT',
            previewUrl: preview.previewUrl,
            previewPublicId: preview.previewPublicId,
            thumbnailUrl: preview.thumbnailUrl,
            productionStorageDriver: prod.driver,
            productionStorageKey: prod.storageKey,
            sourceFilename: matchedFile.originalname,
            widthPx: meta.width || null,
            heightPx: meta.height || null,
            fileSizeBytes: matchedFile.buffer.byteLength,
            hasTransparency: Boolean(meta.hasAlpha),
            sha256: prod.sha256,
          };
        } else if (row.previewUrl) {
          assetData = {
            variantRole: 'DEFAULT',
            previewUrl: String(row.previewUrl),
            thumbnailUrl: String(row.thumbnailUrl || row.previewUrl),
            sourceFilename: filename || null,
          };
        }

        // Resolve or create categories by name/slug
        const catIds: number[] = [];
        for (const catName of categorySlugs) {
          const cSlug = makeSlug(catName);
          const cat = await prisma.designCategory.upsert({
            where: { slug: cSlug },
            update: {},
            create: { name: catName, slug: cSlug },
          });
          catIds.push(cat.id);
        }

        const existingByCode = await prisma.design.findUnique({ where: { code } });
        if (existingByCode) {
          await prisma.design.update({
            where: { id: existingByCode.id },
            data: {
              title,
              pricingMode: row.pricingMode || 'FIXED',
              extraPrice: Number(row.extraPrice || 0),
              isTrending: String(row.isTrending).toLowerCase() === 'true',
              isFeatured: String(row.isFeatured).toLowerCase() === 'true',
              ...(assetData ? { assets: { create: assetData } } : {}),
            },
          });
          results.push({ filename, designId: existingByCode.id, status: 'updated' });
        } else {
          const baseSlug = makeSlug(title);
          const dupSlug = await prisma.design.findUnique({ where: { slug: baseSlug } });
          const created = await prisma.design.create({
            data: {
              code,
              title,
              slug: dupSlug ? `${baseSlug}-${Date.now()}` : baseSlug,
              description: row.description || null,
              pricingMode: row.pricingMode || 'FIXED',
              extraPrice: Number(row.extraPrice || 0),
              isTrending: String(row.isTrending).toLowerCase() === 'true',
              isFeatured: String(row.isFeatured).toLowerCase() === 'true',
              isNewArrival: true,
              ...(assetData ? { assets: { create: assetData } } : {}),
              categories: catIds.length ? { create: catIds.map((categoryId) => ({ categoryId })) } : undefined,
              compatibility: {
                create: {
                  allowedSides: ['FRONT', 'BACK'],
                  allowedPlacements: placements,
                },
              },
            },
          });
          for (const tName of tagList) {
            const tag = await prisma.designTag.upsert({
              where: { slug: makeSlug(tName) },
              update: {},
              create: { name: tName, slug: makeSlug(tName) },
            });
            await prisma.designTagMap.upsert({
              where: { designId_tagId: { designId: created.id, tagId: tag.id } },
              update: {},
              create: { designId: created.id, tagId: tag.id },
            });
          }
          results.push({ filename, designId: created.id, status: 'created' });
        }
      } catch (err: any) {
        results.push({ filename, status: 'failed', error: err.message });
      }
    }

    invalidateBuilderCaches();
    res.json({ success: true, data: results });
  } catch (err) {
    next(err);
  }
}

// ── 7.6 Add-ons & Rules ───────────────────────────────────────────────────────

export async function listAdminAddons(_req: Request, res: Response, next: NextFunction) {
  try {
    const addons = await prisma.addon.findMany({
      include: { rules: true },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    });
    res.json({ success: true, data: addons.map((a) => ({ ...a, price: Number(a.price) })) });
  } catch (err) {
    next(err);
  }
}

export async function createAdminAddon(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, code, addonType, description, price, defaultPlacementKey, displayOrder, isActive, rules } = req.body;
    if (!name || !addonType || price === undefined || !defaultPlacementKey) {
      throw createError(422, 'name, addonType, price, and defaultPlacementKey are required');
    }

    let previewUrl: string | null = req.body.previewUrl || null;
    let previewPublicId: string | null = null;
    let prodDriver = 'local';
    let prodKey: string | null = null;
    let widthPx: number | null = null;
    let heightPx: number | null = null;

    if (req.file) {
      const mime = detectImageSignature(req.file.buffer);
      if (!mime) throw createError(400, 'Add-on artwork must be PNG or JPG');
      const meta = await sharp(req.file.buffer).metadata();
      widthPx = meta.width || null;
      heightPx = meta.height || null;
      const [preview, prod] = await Promise.all([
        storePreviewAsset(req.file.buffer, 'crazzzy/builder/addons', { maxWidth: 800 }),
        storeProductionAsset(req.file.buffer, req.file.originalname, mime, 'addons', { allowLargeCatalogRef: true }),
      ]);
      previewUrl = preview.previewUrl;
      previewPublicId = preview.previewPublicId;
      prodDriver = prod.driver;
      prodKey = prod.storageKey;
    }

    const parsedRules = rules ? (typeof rules === 'string' ? JSON.parse(rules) : rules) : [];

    const addon = await prisma.addon.create({
      data: {
        code: code ? String(code).trim() : `ADD-${Date.now().toString(36).toUpperCase()}`,
        name: String(name).trim(),
        addonType: String(addonType).trim().toUpperCase(),
        description: description || null,
        price: Number(price),
        defaultPlacementKey: String(defaultPlacementKey).trim(),
        previewUrl,
        previewPublicId,
        productionStorageDriver: prodDriver,
        productionStorageKey: prodKey,
        widthPx,
        heightPx,
        displayOrder: Number(displayOrder || 0),
        isActive: isActive !== 'false' && isActive !== false,
        rules: parsedRules.length
          ? {
              create: parsedRules.map((r: any) => ({
                compatibleCategoryIds: parseIntArray(r.compatibleCategoryIds),
                compatibleDesignIds: parseIntArray(r.compatibleDesignIds),
                compatibleProductIds: parseIntArray(r.compatibleProductIds),
                compatibleColorIds: parseIntArray(r.compatibleColorIds),
                compatibleSizeIds: parseIntArray(r.compatibleSizeIds),
                compatiblePlacements: parseStringArray(r.compatiblePlacements),
                priority: Number(r.priority || 0),
                isActive: r.isActive !== false,
              })),
            }
          : undefined,
      },
      include: { rules: true },
    });

    invalidateBuilderCaches();
    res.status(201).json({ success: true, data: addon });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminAddon(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    const existing = await prisma.addon.findUnique({ where: { id } });
    if (!existing) throw createError(404, 'Add-on not found');

    const { name, addonType, description, price, defaultPlacementKey, displayOrder, isActive, rules } = req.body;
    let previewUrl = existing.previewUrl;
    let previewPublicId = existing.previewPublicId;
    let prodDriver = existing.productionStorageDriver;
    let prodKey = existing.productionStorageKey;

    if (req.file) {
      const mime = detectImageSignature(req.file.buffer);
      if (!mime) throw createError(400, 'Add-on artwork must be PNG or JPG');
      const [preview, prod] = await Promise.all([
        storePreviewAsset(req.file.buffer, 'crazzzy/builder/addons', { maxWidth: 800 }),
        storeProductionAsset(req.file.buffer, req.file.originalname, mime, 'addons', { allowLargeCatalogRef: true }),
      ]);
      previewUrl = preview.previewUrl;
      previewPublicId = preview.previewPublicId;
      prodDriver = prod.driver;
      prodKey = prod.storageKey;
    }

    const parsedRules = rules !== undefined ? (typeof rules === 'string' ? JSON.parse(rules) : rules) : undefined;
    if (parsedRules !== undefined) {
      await prisma.addonRule.deleteMany({ where: { addonId: id } });
      if (parsedRules.length) {
        await prisma.addonRule.createMany({
          data: parsedRules.map((r: any) => ({
            addonId: id,
            compatibleCategoryIds: parseIntArray(r.compatibleCategoryIds),
            compatibleDesignIds: parseIntArray(r.compatibleDesignIds),
            compatibleProductIds: parseIntArray(r.compatibleProductIds),
            compatibleColorIds: parseIntArray(r.compatibleColorIds),
            compatibleSizeIds: parseIntArray(r.compatibleSizeIds),
            compatiblePlacements: parseStringArray(r.compatiblePlacements),
            priority: Number(r.priority || 0),
            isActive: r.isActive !== false,
          })),
        });
      }
    }

    const updated = await prisma.addon.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(addonType !== undefined ? { addonType: String(addonType).trim().toUpperCase() } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(price !== undefined ? { price: Number(price) } : {}),
        ...(defaultPlacementKey !== undefined ? { defaultPlacementKey: String(defaultPlacementKey).trim() } : {}),
        ...(displayOrder !== undefined ? { displayOrder: Number(displayOrder) } : {}),
        ...(isActive !== undefined ? { isActive: isActive !== 'false' && isActive !== false } : {}),
        previewUrl,
        previewPublicId,
        productionStorageDriver: prodDriver,
        productionStorageKey: prodKey,
      },
      include: { rules: true },
    });

    invalidateBuilderCaches();
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminAddon(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    await prisma.addon.update({ where: { id }, data: { isActive: false } });
    invalidateBuilderCaches();
    res.json({ success: true, message: 'Add-on deactivated' });
  } catch (err) {
    next(err);
  }
}

// ── 7.7 Print Zones & Builder Settings ────────────────────────────────────────

export async function listAdminPrintZones(_req: Request, res: Response, next: NextFunction) {
  try {
    const zones = await prisma.printZone.findMany({
      include: { product: { select: { id: true, title: true } }, size: { select: { id: true, name: true, code: true } } },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    });
    res.json({ success: true, data: zones });
  } catch (err) {
    next(err);
  }
}

export async function upsertPrintZone(req: Request, res: Response, next: NextFunction) {
  try {
    const id = req.params.id ? parseInt(req.params.id as string, 10) : null;
    const {
      productId,
      sizeId,
      placementKey,
      name,
      placementType,
      side,
      normX,
      normY,
      normWidth,
      normHeight,
      maxWidthInches,
      maxHeightInches,
      preferredWidthInches,
      preferredHeightInches,
      alignment,
      defaultRotation,
      displayOrder,
      isActive,
    } = req.body;

    const payload = {
      productId: productId ? parseInt(productId, 10) : null,
      sizeId: sizeId ? parseInt(sizeId, 10) : null,
      placementKey: String(placementKey).trim(),
      name: String(name).trim(),
      placementType: String(placementType || 'BOTH'),
      side: String(side).toUpperCase(),
      normX: Number(normX),
      normY: Number(normY),
      normWidth: Number(normWidth),
      normHeight: Number(normHeight),
      maxWidthInches: Number(maxWidthInches),
      maxHeightInches: Number(maxHeightInches),
      preferredWidthInches: preferredWidthInches ? Number(preferredWidthInches) : null,
      preferredHeightInches: preferredHeightInches ? Number(preferredHeightInches) : null,
      alignment: String(alignment || 'CENTER'),
      defaultRotation: Number(defaultRotation || 0),
      displayOrder: Number(displayOrder || 0),
      isActive: isActive !== false,
    };

    const zone = id
      ? await prisma.printZone.update({ where: { id }, data: payload })
      : await prisma.printZone.create({ data: payload });

    invalidateBuilderCaches();
    res.json({ success: true, data: zone });
  } catch (err) {
    next(err);
  }
}

export async function deletePrintZone(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseInt(req.params.id as string, 10);
    await prisma.printZone.delete({ where: { id } });
    invalidateBuilderCaches();
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function getAdminBuilderConfigs(_req: Request, res: Response, next: NextFunction) {
  try {
    const configs = await prisma.builderConfig.findMany({
      include: { product: { select: { id: true, title: true } } },
      orderBy: { id: 'asc' },
    });
    res.json({ success: true, data: configs });
  } catch (err) {
    next(err);
  }
}

export async function upsertAdminBuilderConfig(req: Request, res: Response, next: NextFunction) {
  try {
    const productId = req.body.productId ? parseInt(req.body.productId, 10) : null;
    const existing = await prisma.builderConfig.findFirst({ where: { productId } });
    const defaultPlacements = ['front_centre', 'back_centre', 'left_chest', 'left_sleeve', 'right_sleeve', 'back_neck'];

    const data = {
      mainDesignEnabled:
        req.body.mainDesignEnabled !== undefined
          ? req.body.mainDesignEnabled !== false
          : (existing?.mainDesignEnabled ?? true),
      maxTotalLayers: Number(req.body.maxTotalLayers ?? existing?.maxTotalLayers ?? 6),
      maxFrontLayers: Number(req.body.maxFrontLayers ?? existing?.maxFrontLayers ?? 1),
      maxBackLayers: Number(req.body.maxBackLayers ?? existing?.maxBackLayers ?? 1),
      allowedSides: parseStringArray(req.body.allowedSides ?? existing?.allowedSides ?? ['FRONT', 'BACK']),
      allowedPlacements: parseStringArray(
        req.body.allowedPlacements ?? existing?.allowedPlacements ?? defaultPlacements
      ),
      allowDuplicateDesign:
        req.body.allowDuplicateDesign !== undefined
          ? Boolean(req.body.allowDuplicateDesign)
          : (existing?.allowDuplicateDesign ?? false),
      allowOverlap:
        req.body.allowOverlap !== undefined
          ? Boolean(req.body.allowOverlap)
          : (existing?.allowOverlap ?? false),
      allowSameZoneMultiple:
        req.body.allowSameZoneMultiple !== undefined
          ? Boolean(req.body.allowSameZoneMultiple)
          : (existing?.allowSameZoneMultiple ?? false),
      customUploadEnabled:
        req.body.customUploadEnabled !== undefined
          ? req.body.customUploadEnabled !== false
          : (existing?.customUploadEnabled ?? true),
      customUploadPrice: Number(req.body.customUploadPrice ?? existing?.customUploadPrice ?? 0),
      customLogoUploadPrice: Number(
        req.body.customLogoUploadPrice ?? (existing as any)?.customLogoUploadPrice ?? 70
      ),
      customTextPrice: Number(req.body.customTextPrice ?? (existing as any)?.customTextPrice ?? 49),
      addonsEnabled:
        req.body.addonsEnabled !== undefined
          ? req.body.addonsEnabled !== false
          : (existing?.addonsEnabled ?? true),
      maxUploadSizeMb: Number(req.body.maxUploadSizeMb ?? existing?.maxUploadSizeMb ?? 10),
      minDpiWarning: Number(req.body.minDpiWarning ?? existing?.minDpiWarning ?? 150),
      minDpiBlock: Number(req.body.minDpiBlock ?? existing?.minDpiBlock ?? 72),
      maxPixelWidth: Number(req.body.maxPixelWidth ?? existing?.maxPixelWidth ?? 12000),
      maxPixelHeight: Number(req.body.maxPixelHeight ?? existing?.maxPixelHeight ?? 12000),
      allowedUploadMimes: parseStringArray(
        req.body.allowedUploadMimes ?? existing?.allowedUploadMimes ?? ['image/png', 'image/jpeg']
      ),
      frontPlacementFee: Number(req.body.frontPlacementFee ?? existing?.frontPlacementFee ?? 0),
      backPlacementFee: Number(req.body.backPlacementFee ?? existing?.backPlacementFee ?? 0),
      twoSidePrintFee: Number(req.body.twoSidePrintFee ?? (existing as any)?.twoSidePrintFee ?? 100),
      disclaimerEmail: String(req.body.disclaimerEmail ?? existing?.disclaimerEmail ?? 'support@crazzzy.in'),
      disclaimerPhone: String(req.body.disclaimerPhone ?? existing?.disclaimerPhone ?? '+91-9987355267'),
      rankingWindowDays: Number(req.body.rankingWindowDays ?? existing?.rankingWindowDays ?? 30),
      sizeChartData: req.body.sizeChartData ?? (existing?.sizeChartData as any) ?? undefined,
      isActive:
        req.body.isActive !== undefined
          ? req.body.isActive !== false
          : (existing?.isActive ?? true),
    };

    const cfg = existing
      ? await prisma.builderConfig.update({ where: { id: existing.id }, data })
      : await prisma.builderConfig.create({ data: { ...data, productId } });

    // When saving global settings with applyToAllProducts, sync shared fees/rules across product configs
    if (productId === null && req.body.applyToAllProducts) {
      await prisma.builderConfig.updateMany({
        where: { productId: { not: null } },
        data: {
          twoSidePrintFee: data.twoSidePrintFee,
          customUploadEnabled: data.customUploadEnabled,
          customUploadPrice: data.customUploadPrice,
          customLogoUploadPrice: data.customLogoUploadPrice,
          customTextPrice: data.customTextPrice,
          addonsEnabled: data.addonsEnabled,
          maxUploadSizeMb: data.maxUploadSizeMb,
          disclaimerEmail: data.disclaimerEmail,
          disclaimerPhone: data.disclaimerPhone,
        },
      });
    }

    invalidateBuilderCaches();
    res.json({ success: true, data: cfg });
  } catch (err) {
    next(err);
  }
}

// ── 7.8 Ranking & Order Production Assets ─────────────────────────────────────

export async function recomputeDesignRankings(_req: Request, res: Response, next: NextFunction) {
  try {
    const cfg = await prisma.builderConfig.findFirst({ where: { productId: null } });
    const windowDays = cfg?.rankingWindowDays || 30;
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

    // Aggregate recent custom snapshots to compute rolling trending & bestseller scores
    const recentSnapshots = await prisma.configurationSnapshot.findMany({
      where: { createdAt: { gte: since } },
      select: { snapshotData: true },
    });

    const recentSales = new Map<number, number>();
    for (const snap of recentSnapshots) {
      const data = snap.snapshotData as any;
      for (const layer of data?.layers || []) {
        const dId = layer?.design?.id;
        if (dId) recentSales.set(dId, (recentSales.get(dId) || 0) + 1);
      }
    }

    const allDesigns = await prisma.design.findMany({
      select: { id: true, salesCount: true, viewCount: true },
    });

    await prisma.$transaction(
      allDesigns.map((d) => {
        const recent = recentSales.get(d.id) || 0;
        const trendingScore = recent * 10 + d.viewCount * 0.2;
        const bestSellerScore = d.salesCount * 5 + recent * 3;
        return prisma.design.update({
          where: { id: d.id },
          data: { trendingScore, bestSellerScore },
        });
      })
    );

    invalidateBuilderCaches();
    res.json({ success: true, message: `Recomputed rankings for ${allDesigns.length} designs (${windowDays}d window).` });
  } catch (err) {
    next(err);
  }
}

export async function downloadProductionUpload(req: Request, res: Response, next: NextFunction) {
  try {
    const uploadId = req.params.id as string;
    const upload = await prisma.customUpload.findUnique({ where: { id: uploadId } });
    if (!upload) throw createError(404, 'Custom upload not found');
    if (upload.status === 'RAW_PRUNED' || upload.status === 'PURGED' || !upload.productionStorageKey) {
      throw createError(404, 'Raw production artwork was pruned after the order retention window.');
    }

    const asset = await readProductionAsset(upload.productionStorageDriver, upload.productionStorageKey);
    if (req.query.mode === 'url') {
      return res.json({
        success: true,
        data: {
          downloadUrl: asset.redirectUrl,
          filename: upload.originalFilename,
        },
      });
    }
    return res.redirect(asset.redirectUrl);
  } catch (err) {
    next(err);
  }
}

export async function getAdminUploadStats(req: Request, res: Response, next: NextFunction) {
  try {
    const abandonedDays = req.query.abandonedDays ? parseInt(req.query.abandonedDays as string, 10) : 7;
    const deliveredDays = req.query.deliveredDays ? parseInt(req.query.deliveredDays as string, 10) : 45;
    const stats = await getUploadStorageStats(
      isNaN(abandonedDays) ? 7 : abandonedDays,
      isNaN(deliveredDays) ? 45 : deliveredDays
    );
    res.json({ success: true, data: stats });
  } catch (err) {
    next(err);
  }
}

export async function runAdminUploadCleanup(req: Request, res: Response, next: NextFunction) {
  try {
    const abandonedDays = req.body?.abandonedDays !== undefined ? Number(req.body.abandonedDays) : 7;
    const deliveredDays = req.body?.deliveredDays !== undefined ? Number(req.body.deliveredDays) : 45;
    const dryRun = Boolean(req.body?.dryRun);
    const summary = await cleanupCustomUploads({ abandonedDays, deliveredDays, dryRun });
    res.json({ success: true, data: summary });
  } catch (err) {
    next(err);
  }
}

export async function flagSnapshotProductionAdjustment(req: Request, res: Response, next: NextFunction) {
  try {
    const snapshotId = parseInt(req.params.snapshotId as string, 10);
    const { productionFlagged, productionFlagReason } = req.body;
    const updated = await prisma.configurationSnapshot.update({
      where: { id: snapshotId },
      data: {
        productionFlagged: Boolean(productionFlagged),
        productionFlagReason: productionFlagReason || null,
        customerApprovedAt: productionFlagged ? null : undefined,
      },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}
