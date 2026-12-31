import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/db';
import { createError } from '../middlewares/errorMiddleware';

const CART_INCLUDE = {
  items: {
    orderBy: { id: 'asc' as const },
    include: {
      product: {
        include: { category: true },
      },
      variant: true,
      configuration: {
        include: {
          color: true,
          size: true,
          layers: {
            orderBy: { zIndex: 'asc' as const },
            include: {
              design: { select: { id: true, title: true, code: true, assets: { take: 1 } } },
              addon: { select: { id: true, name: true, addonType: true, previewUrl: true } },
              customUpload: { select: { id: true, originalFilename: true, previewUrl: true } },
            },
          },
        },
      },
    },
  },
};

// Fetch the user's cart
export async function getCart(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) throw createError(401, 'Unauthorized');

    const cart = await prisma.cart.findUnique({
      where: { userId },
      include: CART_INCLUDE,
    });

    if (!cart) {
      return res.json({ success: true, cart: { items: [] } });
    }

    res.json({ success: true, cart });
  } catch (err) {
    next(err);
  }
}

// Merge local storage cart with database cart
export async function mergeCart(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) throw createError(401, 'Unauthorized');

    const { items } = req.body; // Array of { productId, variantId, configurationId, quantity }
    if (!Array.isArray(items)) {
      throw createError(400, 'Items must be an array');
    }

    let cart = await prisma.cart.findUnique({ where: { userId } });
    if (!cart) {
      cart = await prisma.cart.create({ data: { userId } });
    }

    for (const localItem of items) {
      const parsedProductId = parseInt(localItem.productId as string, 10);
      const parsedVariantId = localItem.variantId ? parseInt(localItem.variantId as string, 10) : null;
      const configurationId = localItem.configurationId ? String(localItem.configurationId) : null;
      const quantity = Math.max(1, parseInt(localItem.quantity as string, 10) || 1);

      if (isNaN(parsedProductId)) continue;

      const product = await prisma.product.findUnique({ where: { id: parsedProductId } });
      if (!product || !product.isActive) continue;

      if (configurationId) {
        const cfg = await prisma.customerConfiguration.findUnique({ where: { id: configurationId } });
        if (!cfg) continue;

        // Claim guest configuration for the authenticated user
        if (!cfg.userId) {
          await prisma.customerConfiguration.update({
            where: { id: configurationId },
            data: { userId },
          });
        }

        const existingCustom = await prisma.cartItem.findFirst({
          where: { cartId: cart.id, configurationId },
        });
        if (existingCustom) {
          await prisma.cartItem.update({
            where: { id: existingCustom.id },
            data: { quantity: Math.max(existingCustom.quantity, quantity) },
          });
        } else {
          await prisma.cartItem.create({
            data: {
              cartId: cart.id,
              productId: parsedProductId,
              productVariantId: null,
              configurationId,
              quantity,
            },
          });
        }
        continue;
      }

      const existingItem = await prisma.cartItem.findFirst({
        where: {
          cartId: cart.id,
          productId: parsedProductId,
          productVariantId: parsedVariantId,
          configurationId: null,
        },
      });

      if (existingItem) {
        await prisma.cartItem.update({
          where: { id: existingItem.id },
          data: { quantity: Math.max(existingItem.quantity, quantity) },
        });
      } else {
        await prisma.cartItem.create({
          data: {
            cartId: cart.id,
            productId: parsedProductId,
            productVariantId: parsedVariantId,
            configurationId: null,
            quantity,
          },
        });
      }
    }

    const updatedCart = await prisma.cart.findUnique({
      where: { userId },
      include: CART_INCLUDE,
    });

    res.json({ success: true, cart: updatedCart });
  } catch (err) {
    next(err);
  }
}

// Update a specific item in the cart (Add/Update/Remove)
export async function updateCartItem(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) throw createError(401, 'Unauthorized');

    const { productId, variantId, configurationId, quantity } = req.body;
    const parsedProductId = parseInt(productId as string, 10);
    const parsedVariantId = variantId ? parseInt(variantId as string, 10) : null;
    const parsedConfigId = configurationId ? String(configurationId) : null;
    const parsedQuantity = parseInt(quantity as string, 10);

    if (isNaN(parsedProductId) || isNaN(parsedQuantity)) {
      throw createError(400, 'Invalid parameters');
    }

    let cart = await prisma.cart.findUnique({ where: { userId } });
    if (!cart) {
      cart = await prisma.cart.create({ data: { userId } });
    }

    const existingItem = await prisma.cartItem.findFirst({
      where: parsedConfigId
        ? { cartId: cart.id, configurationId: parsedConfigId }
        : {
            cartId: cart.id,
            productId: parsedProductId,
            productVariantId: parsedVariantId,
            configurationId: null,
          },
    });

    if (parsedQuantity <= 0) {
      if (existingItem) {
        await prisma.cartItem.delete({ where: { id: existingItem.id } });
      }
    } else if (existingItem) {
      await prisma.cartItem.update({
        where: { id: existingItem.id },
        data: { quantity: parsedQuantity },
      });
    } else {
      await prisma.cartItem.create({
        data: {
          cartId: cart.id,
          productId: parsedProductId,
          productVariantId: parsedConfigId ? null : parsedVariantId,
          configurationId: parsedConfigId,
          quantity: parsedQuantity,
        },
      });
    }

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// Clear cart
export async function clearCart(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) throw createError(401, 'Unauthorized');

    const cart = await prisma.cart.findUnique({ where: { userId } });
    if (cart) {
      await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    }

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

// Sync cart (Full overwrite from frontend Redux state)
export async function syncCart(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) throw createError(401, 'Unauthorized');

    const { items } = req.body;
    if (!Array.isArray(items)) throw createError(400, 'Items must be an array');

    let cart = await prisma.cart.findUnique({ where: { userId } });
    if (!cart) {
      cart = await prisma.cart.create({ data: { userId } });
    }

    await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });

    const parsedItems = items
      .map((localItem: any) => ({
        productId: parseInt(localItem.productId as string, 10),
        variantId: localItem.variantId ? parseInt(localItem.variantId as string, 10) : null,
        configurationId: localItem.configurationId ? String(localItem.configurationId) : null,
        quantity: Math.max(1, localItem.quantity || 1),
      }))
      .filter((i: any) => !isNaN(i.productId));

    const activeProducts = await prisma.product.findMany({
      where: { id: { in: parsedItems.map((i: any) => i.productId) }, isActive: true },
      select: { id: true },
    });
    const activeProductIds = new Set(activeProducts.map((p: any) => p.id));

    const configIds = parsedItems.map((i) => i.configurationId).filter((id): id is string => Boolean(id));
    const validConfigs = configIds.length
      ? await prisma.customerConfiguration.findMany({
          where: { id: { in: configIds } },
          select: { id: true },
        })
      : [];
    const validConfigIds = new Set(validConfigs.map((c) => c.id));

    const cartItemsToCreate = parsedItems
      .filter((i) => activeProductIds.has(i.productId))
      .filter((i) => !i.configurationId || validConfigIds.has(i.configurationId))
      .map((i) => ({
        cartId: cart!.id,
        productId: i.productId,
        productVariantId: i.configurationId ? null : i.variantId,
        configurationId: i.configurationId,
        quantity: i.quantity,
      }));

    if (cartItemsToCreate.length > 0) {
      await prisma.cartItem.createMany({ data: cartItemsToCreate });
    }

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}
