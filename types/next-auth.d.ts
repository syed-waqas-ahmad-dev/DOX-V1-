import NextAuth, { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: string;
      isEmailVerified?: boolean;
      revoked?: boolean;
    } & DefaultSession["user"];
  }

  interface User {
    id: string;
    role: string;
    isEmailVerified?: boolean;
    tokenVersion?: number;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string;
    role: string;
    isEmailVerified?: boolean;
    tokenVersion?: number;
    revoked?: boolean;
  }
}
