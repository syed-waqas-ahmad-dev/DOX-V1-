import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifySuperAdminAuth } from '@/lib/auth-guard';
import { getAdminsList, type AdminUserItem } from './actions';
import { ManageAdminsClient } from './ManageAdminsClient';

export default async function ManageAdminsPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  // Authoritatively verify Super Admin against live DB
  const auth = await verifySuperAdminAuth();
  if (!auth.authorized) {
    redirect('/admin?error=unauthorized');
  }

  // Load admins via Server Action
  const res = await getAdminsList();
  const admins: AdminUserItem[] = res.success && res.data ? res.data : [];

  return (
    <ManageAdminsClient
      initialAdmins={admins}
      isSuperAdmin={true}
    />
  );
}
