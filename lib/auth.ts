import { NextAuthOptions } from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';
import GoogleProvider from 'next-auth/providers/google';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import {
  connectToDatabase,
  isApprovedMockEnvironment,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { MockDb } from '@/lib/db/mock-store';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { User } from '@/models/User';
import { UserRole } from '@/types';
import { headers as nextHeaders } from 'next/headers';

const CREDENTIALS_LOGIN_EMAIL_MAX_ATTEMPTS = 8;
const CREDENTIALS_LOGIN_EMAIL_WINDOW_MS = 900000;
const CREDENTIALS_LOGIN_IP_MAX_ATTEMPTS = 30;
const CREDENTIALS_LOGIN_IP_WINDOW_MS = 900000;
const CREDENTIALS_LOGIN_DUMMY_BCRYPT_HASH =
  '$2b$10$/WyelRwOIk0w0/TLd2DiaOLBWXi.Jrk.KWhPTij0nwtFmZoulYbDi';
const REFERRAL_CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_REFERRAL_CODE_RETRIES = 5;

function generateCryptoReferralCode(): string {
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += REFERRAL_CODE_ALPHABET[crypto.randomInt(0, REFERRAL_CODE_ALPHABET.length)];
  }
  return `USR-${suffix}`;
}

function isReferralCodeDuplicateError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const c = err as { code?: number; message?: string; keyPattern?: Record<string, unknown> };
  const isDup =
    c.code === 11000 || (typeof c.message === 'string' && c.message.includes('E11000'));
  if (!isDup) return false;
  if (c.keyPattern && 'referralCode' in c.keyPattern) return true;
  return typeof c.message === 'string' && c.message.includes('referralCode');
}

async function resolveCredentialsClientIp(req?: {
  headers?: Record<string, unknown>;
}): Promise<string> {
  if (req?.headers) {
    if (typeof (req.headers as { get?: unknown }).get === 'function') {
      return extractClientIp(req.headers as unknown as Headers);
    }
    const normalizedHeaders = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') {
        normalizedHeaders.set(key, value);
      } else if (Array.isArray(value) && typeof value[0] === 'string') {
        normalizedHeaders.set(key, value[0]);
      }
    }
    return extractClientIp(normalizedHeaders);
  }

  try {
    const headerList = await nextHeaders();
    return extractClientIp(headerList);
  } catch {
    return 'unknown';
  }
}

const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

const authSecret =
  process.env.NEXTAUTH_SECRET ||
  (() => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('NEXTAUTH_SECRET missing in Vercel Env');
    }
    return 'dev-only-fallback';
  })();

interface GoogleProfileClaims {
  email_verified?: boolean;
  sub?: string;
}

interface LiveUserProjection {
  _id: Types.ObjectId | string;
  role?: UserRole | string;
  isEmailVerified?: boolean;
  isDeleted?: boolean;
  isActive?: boolean;
  tokenVersion?: number;
}

export const authOptions: NextAuthOptions = {
  providers: [
    ...(googleClientId && googleClientSecret
      ? [
          GoogleProvider({
            clientId: googleClientId,
            clientSecret: googleClientSecret,
          }),
        ]
      : []),
    CredentialsProvider({
      name: 'Credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials, req) {
        if (!credentials?.email?.trim() || !credentials?.password) return null;

        const cleanEmail = credentials.email.toLowerCase().trim();
        const clientIp = await resolveCredentialsClientIp(req);

        const [ipLimit, emailLimit] = await Promise.all([
          rateLimit(
            `credentials-login:ip:${clientIp}`,
            CREDENTIALS_LOGIN_IP_MAX_ATTEMPTS,
            CREDENTIALS_LOGIN_IP_WINDOW_MS
          ),
          rateLimit(
            `credentials-login:email:${cleanEmail}`,
            CREDENTIALS_LOGIN_EMAIL_MAX_ATTEMPTS,
            CREDENTIALS_LOGIN_EMAIL_WINDOW_MS
          ),
        ]);

        const isIpExceeded = !ipLimit.success && !ipLimit.unavailable;
        const isEmailExceeded = !emailLimit.success && !emailLimit.unavailable;
        if (isIpExceeded || isEmailExceeded) {
          return null;
        }
        if (ipLimit.unavailable || emailLimit.unavailable) {
          if (process.env.NODE_ENV === 'production') {
            return null;
          }
          console.warn('[AUTH CREDENTIALS] Rate limit store unavailable in non-production; continuing login.');
        }

        await connectToDatabase();
        if (isDatabaseConfigured() && !isDatabaseConnected()) {
          return null;
        }

        const user = await User.findOne({ email: cleanEmail }).select(
          '+password +role +isActive +isDeleted +tokenVersion'
        );

        if (!user || !user.password) {
          await bcrypt.compare(credentials.password, CREDENTIALS_LOGIN_DUMMY_BCRYPT_HASH);
          return null;
        }

        const isValid = await bcrypt.compare(credentials.password, user.password);
        if (user.isDeleted || user.isActive === false || !isValid) {
          return null;
        }

        const resolvedRole = user.role || UserRole.CUSTOMER;

        return {
          id: user._id.toString(),
          email: user.email,
          name: user.name,
          role: resolvedRole,
          isEmailVerified: user.isEmailVerified || false,
          tokenVersion: user.tokenVersion ?? 0,
        };
      },
    }),
  ],
  session: { strategy: 'jwt' },
  secret: authSecret,
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider === 'google') {
        try {
          await connectToDatabase();
          if (isDatabaseConfigured() && !isDatabaseConnected()) {
            return false;
          }

          const email = user.email?.toLowerCase().trim();
          if (!email) return false;

          // Validate trusted Google OIDC email_verified claim
          const googleClaims = profile as GoogleProfileClaims | undefined;
          const isGoogleEmailVerified = Boolean(googleClaims?.email_verified);
          if (!isGoogleEmailVerified) {
            console.warn('[GOOGLE AUTH] Rejected Google sign-in: email_verified claim is missing or false.');
            return false;
          }

          let dbUser = (await User.findOne({ email })
            .select('role isEmailVerified isDeleted isActive tokenVersion')
            .lean()) as LiveUserProjection | null;

          if (dbUser && (dbUser.isDeleted || dbUser.isActive === false)) {
            console.warn('[GOOGLE AUTH] Rejected Google sign-in: account is suspended or deleted.');
            return false;
          }

          if (!dbUser) {
            let created = null;
            for (let attempt = 0; attempt < MAX_REFERRAL_CODE_RETRIES; attempt++) {
              const myReferralCode = generateCryptoReferralCode();
              try {
                created = await User.create({
                  name: user.name || 'Google User',
                  email,
                  image: user.image || undefined,
                  googleId: googleClaims?.sub || account.providerAccountId,
                  role: UserRole.CUSTOMER,
                  isEmailVerified: true,
                  isActive: true,
                  tokenVersion: 0,
                  referralCode: myReferralCode,
                });
                break;
              } catch (createErr: unknown) {
                if (
                  isReferralCodeDuplicateError(createErr) &&
                  attempt < MAX_REFERRAL_CODE_RETRIES - 1
                ) {
                  continue;
                }
                throw createErr;
              }
            }
            if (!created) {
              return false;
            }
            dbUser = {
              _id: created._id,
              role: created.role,
              isEmailVerified: created.isEmailVerified,
              isDeleted: created.isDeleted,
              isActive: created.isActive,
              tokenVersion: created.tokenVersion,
            };
          }

          user.id = dbUser._id.toString();
          user.role = (dbUser.role as string) || UserRole.CUSTOMER;
          user.isEmailVerified = Boolean(dbUser.isEmailVerified);
          user.tokenVersion = dbUser.tokenVersion ?? 0;
          return true;
        } catch (err) {
          console.error('[GOOGLE AUTH] Error during signIn callback:', err);
          return false;
        }
      }
      return true;
    },
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.role = user.role || UserRole.CUSTOMER;
        token.isEmailVerified = Boolean(user.isEmailVerified);
        token.tokenVersion = user.tokenVersion ?? 0;
        token.revoked = false;
      }

      if (token.revoked) {
        return token;
      }

      if (isDatabaseConfigured()) {
        try {
          await connectToDatabase();
          if (isDatabaseConnected() && token.id) {
            if (!Types.ObjectId.isValid(token.id)) {
              token.revoked = true;
              token.id = '';
              token.role = '';
              token.isEmailVerified = false;
              return token;
            }

            const dbUser = (await User.findById(token.id)
              .select('role isEmailVerified isDeleted isActive tokenVersion')
              .lean()) as LiveUserProjection | null;

            const currentVersion = dbUser?.tokenVersion ?? 0;
            const tokenVersion = token.tokenVersion ?? 0;

            if (
              !dbUser ||
              dbUser.isDeleted ||
              dbUser.isActive === false ||
              currentVersion !== tokenVersion
            ) {
              token.revoked = true;
              token.id = '';
              token.role = '';
              token.isEmailVerified = false;
              return token;
            }

            token.role = (dbUser.role as string) || UserRole.CUSTOMER;
            token.isEmailVerified = Boolean(dbUser.isEmailVerified);
            token.tokenVersion = currentVersion;
            token.revoked = false;
          }
        } catch (err) {
          // Leave token untouched on transient DB failure; DB-backed guards fail closed independently
          console.error('[AUTH JWT] Transient DB verification error:', err);
        }
      } else if (isApprovedMockEnvironment() && token.id) {
        const mockUser = MockDb.getUserById(token.id);
        if (mockUser && (mockUser.isDeleted || mockUser.isActive === false)) {
          token.revoked = true;
          token.id = '';
          token.role = '';
          token.isEmailVerified = false;
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        if (token.revoked || !token.id) {
          session.user.id = '';
          session.user.role = '';
          session.user.isEmailVerified = false;
          session.user.revoked = true;
        } else {
          session.user.id = token.id;
          session.user.role = token.role || UserRole.CUSTOMER;
          session.user.isEmailVerified = Boolean(token.isEmailVerified);
          session.user.revoked = false;
        }
      }
      return session;
    },
  },
  pages: { signIn: '/login' },
};