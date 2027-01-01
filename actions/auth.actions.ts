'use server';

/**
 * @file actions/auth.actions.ts
 * @description Authentication Server Actions (customer registration with referral & verification).
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'node:crypto';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { Referral } from '@/models/Referral';
import { signupSchema, type SignupInput } from '@/lib/validators';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { ReferralStatus, UserRole, type IUser } from '@/types';
import { Types } from 'mongoose';
import { cookies, headers } from 'next/headers';
import { rateLimit, extractClientIp } from '@/lib/rate-limit';
import { isResendConfigured, sendEmailVerificationEmail } from '@/lib/email';
import { sanitizePakistaniPhone } from '@/lib/sanitize';
import {
  createVerificationToken,
  getCanonicalAppUrl,
  revokeVerificationTokenByHash,
} from '@/lib/verification-tokens';

const REGISTER_RATE_LIMIT_IP_MAX = 10;
const REGISTER_RATE_LIMIT_IP_WINDOW_MS = 3600000;
const REFERRAL_CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_ID_COLLISION_RETRIES = 5;

function generateCryptoReferralCode(length = 4): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += REFERRAL_CODE_ALPHABET[crypto.randomInt(0, REFERRAL_CODE_ALPHABET.length)];
  }
  return `USR-${code}`;
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    code?: number;
    message?: string;
    cause?: { code?: number; message?: string };
    errorResponse?: { code?: number; errmsg?: string };
  };
  return (
    candidate.code === 11000 ||
    candidate.cause?.code === 11000 ||
    candidate.errorResponse?.code === 11000 ||
    (typeof candidate.message === 'string' && candidate.message.includes('E11000')) ||
    (typeof candidate.cause?.message === 'string' && candidate.cause.message.includes('E11000')) ||
    (typeof candidate.errorResponse?.errmsg === 'string' &&
      candidate.errorResponse.errmsg.includes('E11000'))
  );
}

function isReferralCodeDuplicateError(err: unknown): boolean {
  if (!isDuplicateKeyError(err)) return false;
  const candidate = err as {
    message?: string;
    keyPattern?: Record<string, unknown>;
  };
  if (candidate.keyPattern && 'referralCode' in candidate.keyPattern) return true;
  return typeof candidate.message === 'string' && candidate.message.includes('referralCode');
}

export async function registerUser(input: SignupInput): Promise<ActionResult<Pick<IUser, '_id' | 'name' | 'email' | 'role'>>> {
  try {
    let ip = 'unknown';
    try {
      const headerList = await headers();
      ip = extractClientIp(headerList);
    } catch {
      ip = '127.0.0.1';
    }

    const rl = await rateLimit(
      `register:ip:${ip}`,
      REGISTER_RATE_LIMIT_IP_MAX,
      REGISTER_RATE_LIMIT_IP_WINDOW_MS
    );
    if (rl.unavailable) {
      if (process.env.NODE_ENV === 'production') {
        return errorResponse('Service temporarily unavailable. Please try again later.');
      }
      console.warn('[registerUser] Rate limit store unavailable in non-production; continuing registration.');
    } else if (!rl.success) {
      return errorResponse('Too many registration attempts. Please try again later.');
    }

    await connectToDatabase();
    const validated = signupSchema.parse(input);

    // Check referral code: from form input OR from 30-day cookie
    let refCodeToUse = validated.referralCode?.trim().toUpperCase();
    if (!refCodeToUse) {
      try {
        const cookieStore = await cookies();
        const cookieRef = cookieStore.get('ref_code')?.value;
        if (cookieRef) refCodeToUse = cookieRef.trim().toUpperCase();
      } catch {
        // cookies() fallback
      }
    }

    if (!isDatabaseConnected()) {
      return errorResponse('Database connection is currently unavailable. Please try again later.');
    }

    const cleanEmail = validated.email.toLowerCase().trim();
    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      return errorResponse('An account with this email address already exists. Please sign in.');
    }

    // Check referral code in DB if provided
    let referredBy: typeof User.prototype._id | undefined = undefined;
    let referrerDoc = null;
    if (refCodeToUse) {
      referrerDoc = await User.findOne({ referralCode: refCodeToUse });
      if (referrerDoc) {
        if (referrerDoc.isActive === false || referrerDoc.isDeleted === true) {
          return errorResponse('This referral code is no longer active.');
        }

        const normalizedReferrerPhone =
          typeof referrerDoc.phone === 'string' && referrerDoc.phone.trim()
            ? sanitizePakistaniPhone(referrerDoc.phone).trim()
            : '';
        const normalizedApplicantPhone =
          typeof validated.phone === 'string' && validated.phone.trim()
            ? sanitizePakistaniPhone(validated.phone).trim()
            : '';

        const isSelfReferral =
          referrerDoc.email.toLowerCase().trim() === cleanEmail ||
          Boolean(
            normalizedApplicantPhone &&
              normalizedReferrerPhone &&
              normalizedReferrerPhone === normalizedApplicantPhone
          );

        if (!isSelfReferral) {
          referredBy = referrerDoc._id;
        } else {
          referrerDoc = null; // Block self-referral
        }
      }
    }

    // Generate unique referral code for the new user: USR-XXXX with bounded collision retry
    let newUser = null;
    for (let attempt = 0; attempt < MAX_ID_COLLISION_RETRIES; attempt++) {
      const myReferralCode = generateCryptoReferralCode(4);
      try {
        // Public signup strictly forces CUSTOMER role. Any user-supplied role is ignored.
        newUser = await User.create({
          name: validated.name.trim(),
          email: cleanEmail,
          phone: validated.phone.trim(),
          password: validated.password, // Mongoose pre-save hook hashes with bcrypt
          role: UserRole.CUSTOMER,
          walletBalance: 0,
          referralCode: myReferralCode,
          ...(referredBy ? { referredBy } : {}),
          addresses: [],
        });
        break;
      } catch (createErr: unknown) {
        if (isReferralCodeDuplicateError(createErr) && attempt < MAX_ID_COLLISION_RETRIES - 1) {
          continue;
        }
        throw createErr;
      }
    }
    if (!newUser) {
      return errorResponse('Unable to complete registration. Please try again.');
    }

    // Create pending Referral record so referrer can see who registered
    if (referrerDoc) {
      try {
        await Referral.create({
          referrerId: referrerDoc._id,
          refereeId: newUser._id,
          referredEmail: newUser.email,
          referredName: newUser.name,
          code: refCodeToUse,
          rewardAmount: 200,
          status: ReferralStatus.PENDING,
        });
      } catch (referralErr: unknown) {
        if (isDuplicateKeyError(referralErr)) {
          // Safe handling when a pending email-only or duplicate Referral record already exists
          try {
            await Referral.findOneAndUpdate(
              {
                referrerId: referrerDoc._id,
                referredEmail: newUser.email,
                status: ReferralStatus.PENDING,
                $or: [{ refereeId: null }, { refereeId: { $exists: false } }],
              },
              { $set: { refereeId: newUser._id } }
            );
          } catch {
            // Non-fatal: registration succeeded and existing Referral row remains intact
          }
        } else {
          throw referralErr;
        }
      }
    }

    let message = 'Welcome to OX Shoes! Account created successfully.';
    if (isResendConfigured()) {
      try {
        const issued = await createVerificationToken({
          userId: newUser._id.toString(),
          email: newUser.email,
          purpose: 'email_verification',
        });

        if (issued.success && issued.rawToken && issued.tokenHash) {
          const verifyUrl = `${getCanonicalAppUrl()}/verify-email?token=${encodeURIComponent(issued.rawToken)}`;
          const delivery = await sendEmailVerificationEmail({
            to: newUser.email,
            name: newUser.name,
            verifyUrl,
            expiresMinutes: 30,
          });

          if (delivery.accepted) {
            message =
              'Welcome to OX Shoes! Account created. A verification email has been submitted for delivery; please check your inbox.';
          } else {
            await revokeVerificationTokenByHash(issued.tokenHash);
            message =
              'Welcome to OX Shoes! Account created, though we could not submit the verification email right now.';
          }
        }
      } catch {
        message =
          'Welcome to OX Shoes! Account created, though we could not submit the verification email right now.';
      }
    }

    return successResponse(
      {
        _id: newUser._id.toString() as unknown as Types.ObjectId,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
      },
      message
    );
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
