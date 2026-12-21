'use server';

/**
 * @file actions/product.actions.ts
 * @description Server Actions for footwear catalogue retrieval and management.
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'node:crypto';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Product } from '@/models/Product';
import { Category } from '@/models/Category';
import { paginateQuery } from '@/lib/db/pagination';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { z } from 'zod';
import {
  ProductCategory,
  ProductSubCategory,
  ProductBrand,
  Department,
  type IProduct,
  type ProductFilters,
} from '@/types';
import { MockDb } from '@/lib/db/mock-store';
import { revalidatePath } from 'next/cache';
import type { Filter } from 'mongodb';
import { Types } from 'mongoose';
import { verifyDepartmentAuth } from '@/lib/auth-guard';
import { escapeRegex } from '@/lib/sanitize';

const productFiltersSchema = z
  .object({
    category: z.union([z.nativeEnum(ProductCategory), z.literal('')]).optional(),
    subCategory: z.union([z.nativeEnum(ProductSubCategory), z.literal('')]).optional(),
    brand: z.union([z.nativeEnum(ProductBrand), z.literal('')]).optional(),
    minPrice: z.number().finite().min(0).optional(),
    maxPrice: z.number().finite().min(0).optional(),
    inStock: z.boolean().optional(),
    onSale: z.boolean().optional(),
    search: z.string().max(200).optional(),
    sortBy: z.enum(['price-asc', 'price-desc', 'rating', 'newest']).optional(),
    page: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const productColorInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    hex: z.string().trim().regex(/^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/),
  })
  .strict();

const productVariantInputSchema = z
  .object({
    _id: z.string().trim().max(64).optional(),
    size: z.string().trim().min(1).max(50),
    color: z.string().trim().min(1).max(100),
    stock: z.number().int().min(0),
    sku: z.string().trim().min(1).max(100),
  })
  .strict();

const createProductInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    nameUr: z.string().trim().min(1).max(250).optional(),
    category: z.nativeEnum(ProductCategory).optional(),
    subCategory: z.nativeEnum(ProductSubCategory).optional(),
    brand: z.nativeEnum(ProductBrand).optional(),
    price: z.number().finite().min(0),
    originalPrice: z.number().finite().min(0).optional(),
    stock: z.number().int().min(0).optional(),
    weight: z.number().finite().min(0).optional(),
    sku: z.string().trim().max(100).optional(),
    images: z.array(z.string().trim().max(2000)).max(20).optional(),
    description: z.string().trim().min(1).max(5000).optional(),
    shortDescription: z.string().trim().max(500).optional(),
    isFeatured: z.boolean().optional(),
    isActive: z.boolean().optional(),
    sizes: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
    colors: z.array(productColorInputSchema).max(30).optional(),
    variants: z.array(productVariantInputSchema).max(200).optional(),
    slug: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const updateProductInputSchema = z
  .object({
    price: z.number().finite().min(0).optional(),
    variants: z.array(productVariantInputSchema).max(200).optional(),
    sizes: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
    colors: z.array(productColorInputSchema).max(30).optional(),
    stock: z.number().int().min(0).optional(),
    isFeatured: z.boolean().optional(),
    images: z.array(z.string().trim().max(2000)).max(20).optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, {
    message: 'At least one valid product update field is required.',
  });

export interface CartValidationItemInput {
  productId: string;
  variantId?: string;
  variantSku?: string;
  size: string;
  color: string;
  quantity: number;
}

export interface CartValidationItemResult {
  productId: string;
  variantId?: string;
  size: string;
  color: string;
  quantity: number;
  valid: boolean;
  reason?:
    | 'product_not_found'
    | 'variant_not_found'
    | 'out_of_stock'
    | 'insufficient_stock'
    | 'invalid_quantity';
  message?: string;
  availableStock?: number;
  currentPrice?: number;
  resolvedVariantId?: string;
  resolvedVariantSku?: string;
}

const normCartValidateAttr = (val?: string) => (val || '').trim().toLowerCase();

export async function validateCartProducts(
  items: CartValidationItemInput[]
): Promise<ActionResult<{ allValid: boolean; results: CartValidationItemResult[] }>> {
  try {
    if (!Array.isArray(items) || items.length === 0) {
      return successResponse({ allValid: true, results: [] });
    }

    await connectToDatabase();

    const dbConnected = isDatabaseConnected();
    if (!dbConnected && !canUseMockDatabase()) {
      return errorResponse('Database connection unavailable. Please try again later.');
    }

    let productMap = new Map<string, IProduct>();
    if (dbConnected) {
      const validObjectIds = Array.from(
        new Set(items.map((i) => i.productId).filter((id) => Types.ObjectId.isValid(id)))
      );
      const products =
        validObjectIds.length > 0
          ? await Product.find({
              _id: { $in: validObjectIds },
              isActive: true,
              isDeleted: { $ne: true },
            }).lean()
          : [];
      productMap = new Map(
        (JSON.parse(JSON.stringify(products)) as IProduct[]).map((p) => [p._id.toString(), p])
      );
    }

    const requestedByKey = new Map<string, number>();

    const results: CartValidationItemResult[] = items.map((item) => {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: false,
          reason: 'invalid_quantity',
          message: 'Quantity must be a positive whole number.',
        };
      }

      const product = dbConnected
        ? Types.ObjectId.isValid(item.productId)
          ? productMap.get(item.productId)
          : undefined
        : MockDb.getProductById(item.productId);

      if (!product || product.isDeleted || product.isActive === false) {
        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: false,
          reason: 'product_not_found',
          message: 'This shoe is no longer available in the catalog.',
        };
      }

      const variants = Array.isArray(product.variants) ? product.variants : [];
      if (variants.length === 0) {
        const availableStock = Math.max(0, product.stock || 0);
        const dedupKey = `${product._id.toString()}::SIMPLE`;
        const cumulativeQty = (requestedByKey.get(dedupKey) || 0) + item.quantity;

        if (availableStock === 0) {
          return {
            productId: item.productId,
            variantId: item.variantId,
            size: item.size,
            color: item.color,
            quantity: item.quantity,
            valid: false,
            reason: 'out_of_stock',
            availableStock,
            currentPrice: product.price,
            message: `"${product.name}" is currently out of stock.`,
          };
        }
        if (availableStock < cumulativeQty) {
          return {
            productId: item.productId,
            variantId: item.variantId,
            size: item.size,
            color: item.color,
            quantity: item.quantity,
            valid: false,
            reason: 'insufficient_stock',
            availableStock,
            currentPrice: product.price,
            message: `Only ${availableStock} unit(s) available for "${product.name}".`,
          };
        }
        requestedByKey.set(dedupKey, cumulativeQty);

        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: true,
          availableStock,
          currentPrice: product.price,
        };
      }

      const normSize = normCartValidateAttr(item.size);
      const normColor = normCartValidateAttr(item.color);
      let matched = undefined as IProduct['variants'][number] | undefined;

      if (item.variantId && item.variantId.trim()) {
        const targetId = item.variantId.trim();
        matched = variants.find((v) => v._id?.toString() === targetId);
        if (
          matched &&
          ((normSize && normCartValidateAttr(matched.size) !== normSize) ||
            (normColor && normCartValidateAttr(matched.color) !== normColor))
        ) {
          matched = undefined;
        }
      } else if (item.variantSku && item.variantSku.trim()) {
        const targetSku = item.variantSku.trim().toUpperCase();
        matched = variants.find((v) => (v.sku || '').trim().toUpperCase() === targetSku);
        if (
          matched &&
          ((normSize && normCartValidateAttr(matched.size) !== normSize) ||
            (normColor && normCartValidateAttr(matched.color) !== normColor))
        ) {
          matched = undefined;
        }
      }

      if (!matched && normSize) {
        const sizeMatches = variants.filter((v) => normCartValidateAttr(v.size) === normSize);
        if (normColor) {
          matched = sizeMatches.find((v) => normCartValidateAttr(v.color) === normColor);
        } else if (sizeMatches.length === 1) {
          matched = sizeMatches[0];
        }
      }

      if (!matched) {
        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: false,
          reason: 'variant_not_found',
          currentPrice: product.price,
          message: `Size ${item.size} (${item.color}) is no longer available for "${product.name}".`,
        };
      }

      const dedupKey = `${product._id.toString()}::${matched._id?.toString() || matched.sku}`;
      const cumulativeQty = (requestedByKey.get(dedupKey) || 0) + item.quantity;
      const availableStock = Math.max(0, matched.stock || 0);

      if (availableStock === 0) {
        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: false,
          reason: 'out_of_stock',
          availableStock,
          currentPrice: product.price,
          resolvedVariantId: matched._id?.toString(),
          resolvedVariantSku: matched.sku,
          message: `Size ${matched.size} (${matched.color}) of "${product.name}" is out of stock.`,
        };
      }

      if (availableStock < cumulativeQty) {
        return {
          productId: item.productId,
          variantId: item.variantId,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
          valid: false,
          reason: 'insufficient_stock',
          availableStock,
          currentPrice: product.price,
          resolvedVariantId: matched._id?.toString(),
          resolvedVariantSku: matched.sku,
          message: `Only ${availableStock} unit(s) available for Size ${matched.size} (${matched.color}).`,
        };
      }

      requestedByKey.set(dedupKey, cumulativeQty);

      return {
        productId: item.productId,
        variantId: item.variantId,
        size: item.size,
        color: item.color,
        quantity: item.quantity,
        valid: true,
        availableStock,
        currentPrice: product.price,
        resolvedVariantId: matched._id?.toString(),
        resolvedVariantSku: matched.sku,
      };
    });

    return successResponse({
      allValid: results.every((r) => r.valid),
      results,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getProducts(filters: ProductFilters = {}): Promise<
  ActionResult<{
    products: IProduct[];
    total: number;
    page: number;
    totalPages: number;
  }>
> {
  try {
    const parsedFilters = productFiltersSchema.safeParse(filters ?? {});
    if (!parsedFilters.success) {
      return errorResponse('Invalid product filter parameters.');
    }
    const validFilters: ProductFilters = {
      ...parsedFilters.data,
      category: parsedFilters.data.category || undefined,
      subCategory: parsedFilters.data.subCategory || undefined,
      brand: parsedFilters.data.brand || undefined,
    };

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse(MockDb.getProducts(validFilters));
    }

    const query: Record<string, unknown> = {
      isActive: true,
      isDeleted: { $ne: true },
    };

    if (validFilters.category) {
      query.category = validFilters.category;
    }
    if (validFilters.subCategory) {
      query.subCategory = validFilters.subCategory;
    }
    if (validFilters.brand) {
      query.brand = validFilters.brand;
    }
    if (validFilters.minPrice !== undefined || validFilters.maxPrice !== undefined) {
      const priceFilter: Record<string, number> = {};
      if (validFilters.minPrice !== undefined) priceFilter.$gte = validFilters.minPrice;
      if (validFilters.maxPrice !== undefined) priceFilter.$lte = validFilters.maxPrice;
      query.price = priceFilter;
    }
    if (validFilters.inStock) {
      query.stock = { $gt: 0 };
    }
    if (validFilters.onSale) {
      query.discount = { $gt: 0 };
    }
    if (validFilters.search) {
      const escapedSearch = escapeRegex(validFilters.search);
      if (escapedSearch) {
        const regex = new RegExp(escapedSearch, 'i');
        query.$or = [
          { name: regex },
          { nameUr: regex },
          { tags: regex },
          { sku: regex },
        ];
      }
    }

    let sort: Record<string, 1 | -1> = { createdAt: -1 };
    if (validFilters.sortBy === 'price-asc') sort = { price: 1 };
    if (validFilters.sortBy === 'price-desc') sort = { price: -1 };
    if (validFilters.sortBy === 'rating') sort = { rating: -1, price: 1 };

    const page = validFilters.page || 1;
    const limit = validFilters.limit || 12;

    const result = await paginateQuery(Product, query as Filter<IProduct>, {
      page,
      limit,
      sort,
      lean: true,
    });

    return successResponse({
      products: JSON.parse(JSON.stringify(result.docs)),
      total: result.totalDocs,
      page: result.page,
      totalPages: result.totalPages,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getProductBySlug(slug: string): Promise<ActionResult<IProduct>> {
  try {
    if (typeof slug !== 'string' || !slug.trim() || slug.trim().length > 200) {
      return errorResponse('Invalid product slug.');
    }
    const cleanSlug = slug.trim();

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      const mockProduct = MockDb.getProductBySlug(cleanSlug);
      if (!mockProduct || mockProduct.isDeleted || mockProduct.isActive === false) {
        return errorResponse('Product not found or is no longer available.');
      }
      return successResponse(mockProduct);
    }

    const product = await Product.findOne({
      slug: cleanSlug,
      isActive: true,
      isDeleted: { $ne: true },
    })
      .populate('sizeGuideId')
      .lean();

    if (!product) {
      return errorResponse('Product not found or is no longer available.');
    }

    return successResponse(JSON.parse(JSON.stringify(product)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getFeaturedProducts(limit = 6): Promise<ActionResult<IProduct[]>> {
  try {
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse(MockDb.getFeaturedProducts(limit));
    }

    const products = await Product.find({ isFeatured: true, isActive: true, isDeleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return successResponse(JSON.parse(JSON.stringify(products)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getNewArrivals(limit = 8): Promise<ActionResult<IProduct[]>> {
  try {
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse(MockDb.getNewArrivals(limit));
    }

    const products = await Product.find({ isActive: true, isDeleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return successResponse(JSON.parse(JSON.stringify(products)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function searchProducts(queryStr: string): Promise<
  ActionResult<Array<{ name: string; nameUr: string; slug: string; price: number; image: string; subCategory: string }>>
> {
  try {
    if (!queryStr || queryStr.trim().length === 0) {
      return successResponse([]);
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse(MockDb.searchProducts(queryStr));
    }

    const escapedQuery = escapeRegex(queryStr);
    if (!escapedQuery) {
      return successResponse([]);
    }
    const regex = new RegExp(escapedQuery, 'i');

    const matches = await Product.find({
      isActive: true,
      isDeleted: { $ne: true },
      $or: [{ name: regex }, { nameUr: regex }, { tags: regex }, { subCategory: regex }],
    })
      .select('name nameUr slug price images subCategory')
      .limit(8)
      .lean();

    const formatted = matches.map((m) => ({
      name: m.name,
      nameUr: m.nameUr,
      slug: m.slug,
      price: m.price,
      image: m.images[0] || '',
      subCategory: m.subCategory,
    }));

    return successResponse(formatted);
  } catch (error: unknown) {
    return handleActionError(error);
  }
}



export async function getAllAdminProducts(search?: string): Promise<ActionResult<IProduct[]>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:read',
    });

    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized: Inventory clearance required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      const res = MockDb.getProducts({ limit: 100, search });
      return successResponse(res.products);
    }

    const query: Record<string, unknown> = { isDeleted: { $ne: true } };
    if (search && search.trim()) {
      const escapedSearch = escapeRegex(search);
      if (escapedSearch) {
        const regex = new RegExp(escapedSearch, 'i');
        query.$or = [{ name: regex }, { nameUr: regex }, { sku: regex }, { category: regex }, { subCategory: regex }];
      }
    }

    const products = await Product.find(query).sort({ createdAt: -1 }).limit(100).lean();
    return successResponse(JSON.parse(JSON.stringify(products)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function createProduct(payload: Partial<IProduct>): Promise<ActionResult<IProduct>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:write',
    });

    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized: Inventory write clearance required.');
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return errorResponse('Invalid product payload.');
    }

    // Silently strip only the UI-only `image` field (sent by CreateProductModal spread)
    const { image: _ignoredUiImage, ...rawCreateInput } = payload as Record<string, unknown>;
    const parsedCreate = createProductInputSchema.safeParse(rawCreateInput);
    if (!parsedCreate.success) {
      return errorResponse('Invalid product fields or unsupported keys provided.');
    }
    const validInput = parsedCreate.data;

    await connectToDatabase();

    // Validate variants if provided
    let normalizedVariants: IProduct['variants'] | undefined;
    let resolvedStock = validInput.stock;
    if (validInput.variants && validInput.variants.length > 0) {
      const seen = new Set<string>();
      const seenSkus = new Set<string>();
      const nextVariants = [];
      for (const v of validInput.variants) {
        const cleanSize = v.size.trim();
        const cleanColor = v.color.trim();
        const cleanSku = v.sku.trim();
        const key = `${cleanSize.toLowerCase()}_${cleanColor.toLowerCase()}`;
        if (seen.has(key)) {
          return errorResponse(`Duplicate variant detected for Size ${cleanSize} (${cleanColor}).`);
        }
        seen.add(key);

        const skuKey = cleanSku.toUpperCase();
        if (seenSkus.has(skuKey)) {
          return errorResponse(`Duplicate variant SKU detected: ${cleanSku}.`);
        }
        seenSkus.add(skuKey);

        nextVariants.push({
          size: cleanSize,
          color: cleanColor,
          sku: cleanSku,
          stock: v.stock,
        });
      }
      normalizedVariants = nextVariants as IProduct['variants'];
      // Authoritative aggregate stock calculation
      resolvedStock = nextVariants.reduce((sum, v) => sum + v.stock, 0);
    }

    const shortDesc =
      validInput.shortDescription ||
      (validInput.description ? validInput.description.slice(0, 200) : 'Handcrafted Pakistani Footwear by OX Shoes');
    const alnumLower = '0123456789abcdefghijklmnopqrstuvwxyz';
    const generateSlugSuffix = () => {
      let s = '';
      for (let i = 0; i < 4; i++) s += alnumLower[crypto.randomInt(0, alnumLower.length)];
      return s;
    };
    const buildSlugBase = () =>
      validInput.slug ||
      (validInput.name
        ? `${validInput.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '')}-${generateSlugSuffix()}`
        : `ox-${Date.now()}-${generateSlugSuffix()}`);
    const buildFinalSku = () =>
      validInput.sku?.trim() ? validInput.sku.trim() : `OX-${crypto.randomInt(1000, 10000)}`;

    const allowlistedProductData: Partial<IProduct> = {
      name: validInput.name,
      ...(validInput.nameUr !== undefined ? { nameUr: validInput.nameUr } : {}),
      ...(validInput.category !== undefined ? { category: validInput.category } : {}),
      ...(validInput.subCategory !== undefined ? { subCategory: validInput.subCategory } : {}),
      ...(validInput.brand !== undefined ? { brand: validInput.brand } : {}),
      price: validInput.price,
      ...(validInput.originalPrice !== undefined ? { originalPrice: validInput.originalPrice } : {}),
      ...(resolvedStock !== undefined ? { stock: resolvedStock } : {}),
      weight: validInput.weight || 750,
      sku: buildFinalSku(),
      images:
        validInput.images && validInput.images.length > 0
          ? validInput.images
          : ['https://images.unsplash.com/photo-1549298916-b41d501d3772?auto=format&fit=crop&w=800&q=80'],
      ...(validInput.description !== undefined ? { description: validInput.description } : {}),
      shortDescription: shortDesc,
      ...(validInput.isFeatured !== undefined ? { isFeatured: validInput.isFeatured } : {}),
      isActive: validInput.isActive !== undefined ? validInput.isActive : true,
      sizes:
        validInput.sizes && validInput.sizes.length > 0
          ? validInput.sizes
          : ['39', '40', '41', '42', '43', '44'],
      colors:
        validInput.colors && validInput.colors.length > 0
          ? validInput.colors
          : [{ name: 'Mustard Brown', hex: '#8B4513' }],
      ...(normalizedVariants !== undefined ? { variants: normalizedVariants } : {}),
      slug: buildSlugBase(),
    };

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot create product.');
      }
      const newProd = MockDb.addProduct(allowlistedProductData);
      revalidatePath('/shop');
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse(newProd);
    }

    let doc = null;
    const hasAutoGeneratedSlug = !validInput.slug;
    const hasAutoGeneratedSku = !validInput.sku?.trim();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        doc = await Product.create({
          ...allowlistedProductData,
          isDeleted: false,
          rating: 5.0,
          numReviews: 0,
        });
        break;
      } catch (createErr: unknown) {
        const errObj =
          createErr && typeof createErr === 'object'
            ? (createErr as { code?: number; message?: string; keyPattern?: Record<string, unknown> })
            : {};
        const isDup =
          errObj.code === 11000 ||
          (typeof errObj.message === 'string' && errObj.message.includes('E11000'));
        const dupSlug =
          hasAutoGeneratedSlug &&
          ((errObj.keyPattern && 'slug' in errObj.keyPattern) ||
            String(errObj.message || '').includes('slug'));
        const dupSku =
          hasAutoGeneratedSku &&
          ((errObj.keyPattern && 'sku' in errObj.keyPattern) ||
            String(errObj.message || '').includes('sku'));
        if (isDup && (dupSlug || dupSku) && attempt < 4) {
          if (dupSlug) allowlistedProductData.slug = buildSlugBase();
          if (dupSku) allowlistedProductData.sku = buildFinalSku();
          continue;
        }
        throw createErr;
      }
    }
    if (!doc) {
      return errorResponse('Failed to generate unique product identifier. Please try again.');
    }

    const plainDoc = JSON.parse(JSON.stringify(doc.toObject ? doc.toObject() : doc));

    revalidatePath('/shop');
    revalidatePath('/admin');
    revalidatePath('/');

    return successResponse(plainDoc);
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function updateProduct(
  productId: string,
  updates: Partial<IProduct>
): Promise<ActionResult<IProduct>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:write',
    });

    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized: Inventory write clearance required.');
    }

    if (typeof productId !== 'string' || !productId.trim()) {
      return errorResponse('Invalid product ID.');
    }

    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return errorResponse('Invalid product update payload.');
    }

    const parsedUpdates = updateProductInputSchema.safeParse(updates);
    if (!parsedUpdates.success) {
      return errorResponse('Invalid product update fields or unsupported keys provided.');
    }
    const validUpdates = parsedUpdates.data;

    await connectToDatabase();

    const dbConnected = isDatabaseConnected();
    if (!dbConnected && !canUseMockDatabase()) {
      return errorResponse('Database connection unavailable. Cannot update product.');
    }

    if (dbConnected && !Types.ObjectId.isValid(productId)) {
      return errorResponse('Invalid product ID.');
    }

    const existingProduct = dbConnected
      ? await Product.findById(productId).lean()
      : MockDb.getProductById(productId);

    if (!existingProduct) {
      return errorResponse('Product not found.');
    }

    const sanitizedUpdates: Partial<IProduct> = {
      ...(validUpdates.price !== undefined ? { price: validUpdates.price } : {}),
      ...(validUpdates.sizes !== undefined ? { sizes: validUpdates.sizes } : {}),
      ...(validUpdates.colors !== undefined ? { colors: validUpdates.colors } : {}),
      ...(validUpdates.isFeatured !== undefined ? { isFeatured: validUpdates.isFeatured } : {}),
      ...(validUpdates.images !== undefined ? { images: validUpdates.images } : {}),
    };

    // If variants are updated, validate integrity and re-synchronize aggregate stock
    if (validUpdates.variants && Array.isArray(validUpdates.variants)) {
      const seen = new Set<string>();
      const seenSkus = new Set<string>();
      const normalizedVariants = [];

      for (const v of validUpdates.variants) {
        const cleanSize = v.size.trim();
        const cleanColor = v.color.trim();
        const cleanSku = v.sku.trim();
        const key = `${cleanSize.toLowerCase()}_${cleanColor.toLowerCase()}`;
        if (seen.has(key)) {
          return errorResponse(`Duplicate variant detected for Size ${cleanSize} (${cleanColor}).`);
        }
        seen.add(key);

        const skuKey = cleanSku.toUpperCase();
        if (seenSkus.has(skuKey)) {
          return errorResponse(`Duplicate variant SKU detected: ${cleanSku}.`);
        }
        seenSkus.add(skuKey);

        normalizedVariants.push({
          ...(v._id ? { _id: v._id } : {}),
          size: cleanSize,
          color: cleanColor,
          sku: cleanSku,
          stock: v.stock,
        });
      }

      sanitizedUpdates.variants = normalizedVariants as IProduct['variants'];
      // Re-synchronize parent stock to equal exact sum of valid variants
      if (normalizedVariants.length > 0) {
        sanitizedUpdates.stock = normalizedVariants.reduce((sum, v) => sum + v.stock, 0);
      }
    } else if (validUpdates.stock !== undefined) {
      const hasExistingVariants =
        Array.isArray(existingProduct.variants) && existingProduct.variants.length > 0;
      if (hasExistingVariants) {
        return errorResponse(
          'Cannot overwrite aggregate stock directly on a variant product. Please update individual size/color variants instead.'
        );
      }
      sanitizedUpdates.stock = validUpdates.stock;
    }

    if (!dbConnected) {
      const updated = MockDb.updateProduct(productId, sanitizedUpdates);
      if (!updated) return errorResponse('Product not found.');
      revalidatePath('/shop');
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse(updated);
    }

    const doc = await Product.findByIdAndUpdate(
      productId,
      { $set: sanitizedUpdates },
      { new: true }
    ).lean();
    if (!doc) {
      return errorResponse('Product not found.');
    }

    revalidatePath('/shop');
    revalidatePath('/admin');
    revalidatePath('/');

    return successResponse(JSON.parse(JSON.stringify(doc)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Granular size-level inventory adjustment by authorized administrators.
 * Updates target variant stock and automatically re-synchronizes parent aggregate stock.
 */
export async function updateVariantStock(
  productId: string,
  size: string,
  newStock: number,
  color?: string
): Promise<ActionResult<IProduct>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'stock:update',
    });

    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized: Inventory stock update clearance required.');
    }

    if (typeof newStock !== 'number' || newStock < 0 || !Number.isInteger(newStock)) {
      return errorResponse('Variant stock must be a non-negative integer.');
    }

    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return errorResponse('Database connection unavailable for variant stock adjustment.');
    }

    if (!Types.ObjectId.isValid(productId)) {
      return errorResponse('Invalid product ID.');
    }

    const product = await Product.findById(productId);
    if (!product) return errorResponse('Product not found.');

    if (!product.variants || product.variants.length === 0) {
      // Product has no variants: update parent stock directly
      product.stock = newStock;
      await product.save();
      revalidatePath('/shop');
      revalidatePath('/admin');
      return successResponse(JSON.parse(JSON.stringify(product)));
    }

    const variantIndex = product.variants.findIndex(
      (v) =>
        v.size.trim().toLowerCase() === size.trim().toLowerCase() &&
        (!color || v.color.trim().toLowerCase() === color.trim().toLowerCase())
    );

    if (variantIndex === -1) {
      return errorResponse(`Variant with Size ${size} not found for this product.`);
    }

    // Update variant stock and synchronize aggregate parent stock
    product.variants[variantIndex].stock = newStock;
    product.stock = product.variants.reduce((sum, v) => sum + Math.max(0, v.stock || 0), 0);
    await product.save();

    revalidatePath('/shop');
    revalidatePath('/admin');
    revalidatePath('/');

    return successResponse(JSON.parse(JSON.stringify(product)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function deleteProduct(productId: string): Promise<ActionResult<{ deleted: boolean }>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:delete',
    });

    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized: Inventory delete clearance required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot delete product.');
      }
      const ok = MockDb.deleteProduct(productId);
      revalidatePath('/shop');
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse({ deleted: ok });
    }

    if (!Types.ObjectId.isValid(productId)) {
      return errorResponse('Invalid product ID.');
    }

    const deletedDoc = await Product.findByIdAndDelete(productId);
    if (!deletedDoc) {
      return errorResponse('Product not found.');
    }

    revalidatePath('/shop');
    revalidatePath('/admin');
    revalidatePath('/');

    return successResponse({ deleted: true });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
