import type { Metadata } from 'next';
import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { AdminTopBanner } from '@/components/admin/AdminTopBanner';
import { isElevatedAdminRole, verifyAdminConsoleAuth } from '@/lib/auth-guard';
import { UserRole } from '@/types';

export const metadata: Metadata = {
  title: 'Admin Console',
  robots: {
    index: false,
    follow: false,
  },
};

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  // Enforce live DB-verified authorization for all admin & assigned manager roles
  const authResult = await verifyAdminConsoleAuth();

  if (!authResult.authorized || !authResult.role) {
    redirect('/my-account');
  }

  if (isElevatedAdminRole(authResult.role)) {
    return (
      <>
        <AdminTopBanner serverSession={session} />
        {children}
      </>
    );
  }

  if (authResult.role === UserRole.MANAGER && authResult.department) {
    return (
      <>
        <AdminTopBanner serverSession={session} />
        {children}
      </>
    );
  }

  redirect('/my-account');
}