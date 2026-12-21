/**
 * @file app/api/search/route.ts
 * @description Fast auto-complete and search route handler for storefront navigation.
 * Enforces IP rate limiting and ReDoS-safe regex escaping.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { escapeRegex } from '@/lib/sanitize';
import { Product } from '@/models/Product';
import { MockDb } from '@/lib/db/mock-store';

export async function GET(req: NextRequest) {
  const ip = extractClientIp(req.headers);
  const limitCheck = await rateLimit(`search:${ip}`, 60, 60_000);
  if (!limitCheck.success) {
    if (limitCheck.unavailable) {
      return NextResponse.json(
        { products: [], error: 'Database connection unavailable.' },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { products: [], error: 'Too many search requests. Please wait a moment.' },
      { status: 429 }
    );
  }

  const searchParams = req.nextUrl.searchParams;
  const rawQuery = (searchParams.get('q') || '').trim().slice(0, 80);

  if (!rawQuery) {
    return NextResponse.json({ products: [], suggestions: [] });
  }

  try {
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return NextResponse.json(
          { products: [], error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      const mockMatches = MockDb.searchProducts(rawQuery);
      return NextResponse.json({ products: mockMatches });
    }

    const escaped = escapeRegex(rawQuery, 80);
    if (!escaped) {
      return NextResponse.json({ products: [], suggestions: [] });
    }
    const regex = new RegExp(escaped, 'i');

    const products = await Product.find({
      isActive: true,
      isDeleted: { $ne: true },
      $or: [{ name: regex }, { nameUr: regex }, { subCategory: regex }, { tags: regex }],
    })
      .select('name nameUr slug price images subCategory brand rating')
      .limit(6)
      .lean();

    const formatted = products.map((p) => ({
      name: p.name,
      nameUr: p.nameUr,
      slug: p.slug,
      price: p.price,
      image: p.images[0] || '',
      subCategory: p.subCategory,
      rating: p.rating,
    }));

    return NextResponse.json({ products: formatted });
  } catch {
    if (canUseMockDatabase()) {
      const mockMatches = MockDb.searchProducts(rawQuery);
      return NextResponse.json({ products: mockMatches });
    }
    return NextResponse.json(
      { products: [], error: 'Search service temporarily unavailable.' },
      { status: 503 }
    );
  }
}
