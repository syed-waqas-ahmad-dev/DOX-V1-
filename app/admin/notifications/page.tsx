import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import AdminNotificationsClient from './AdminNotificationsClient';

export default async function AdminNotificationsPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  const auth = await verifyElevatedAdminAuth();
  if (!auth.authorized) {
    redirect('/admin?error=unauthorized');
  }

  return <AdminNotificationsClient />;
}
