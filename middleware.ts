import { NextRequest, NextResponse } from 'next/server';
import { getToken, type JWT } from 'next-auth/jwt';

type AuthJwtToken = (JWT & { role?: string; revoked?: boolean; id?: string }) | null;

export async function middleware(req: NextRequest) {
  const path = req.nextUrl.pathname;

  // Never block API routes, login route, or Next.js internal server actions
  if (
    path === '/login' ||
    path.startsWith('/login/') ||
    path.startsWith('/api') ||
    req.headers.has('next-action')
  ) {
    return NextResponse.next();
  }

  const secret = process.env.NEXTAUTH_SECRET?.trim();
  const isHttps = req.nextUrl.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';

  let token: AuthJwtToken = null;

  // Only attempt cryptographic JWT verification if secret is configured
  if (secret) {
    token = (await getToken({
      req,
      secret,
      secureCookie: isHttps,
    })) as AuthJwtToken;

    if (!token) {
      token = (await getToken({
        req,
        secret,
        secureCookie: !isHttps,
      })) as AuthJwtToken;
    }

    if (!token) {
      const rawSecureCookie = req.cookies.get('__Secure-next-auth.session-token')?.value;
      if (rawSecureCookie) {
        token = (await getToken({
          req,
          secret,
          cookieName: '__Secure-next-auth.session-token',
        })) as AuthJwtToken;
      }
    }

    if (!token) {
      const rawNonSecureCookie = req.cookies.get('next-auth.session-token')?.value;
      if (rawNonSecureCookie) {
        token = (await getToken({
          req,
          secret,
          cookieName: 'next-auth.session-token',
        })) as AuthJwtToken;
      }
    }
  }

  const isRevokedOrMissing = !token || Boolean(token.revoked) || !token.id;
  const role = token?.role;

  // 1. Admin Panel Protection
  if (path.startsWith('/admin')) {
    if (isRevokedOrMissing) return NextResponse.redirect(new URL('/login', req.url));
    if (role !== 'super_admin' && role !== 'admin' && role !== 'manager') {
      return NextResponse.redirect(new URL('/my-account', req.url));
    }
    if (path.startsWith('/admin/manage-admins') || path.startsWith('/admin/about')) {
      if (role !== 'super_admin') {
        return NextResponse.redirect(new URL('/admin?error=unauthorized', req.url));
      }
    }
    if (path.startsWith('/admin/customers') || path.startsWith('/admin/notifications')) {
      if (role !== 'super_admin' && role !== 'admin') {
        return NextResponse.redirect(new URL('/admin?error=unauthorized', req.url));
      }
    }
  }

  // 2. Rider Delivery Panel Access
  if (path.startsWith('/delivery')) {
    return NextResponse.next();
  }

  // 3. Customer Dashboard & Profile Protection
  if (path.startsWith('/my-account') || path.startsWith('/dashboard')) {
    if (isRevokedOrMissing) return NextResponse.redirect(new URL('/login', req.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/admin/:path*', '/delivery/:path*', '/my-account/:path*', '/dashboard/:path*'],
};