import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { verifyDepartmentAuth } from '@/lib/auth-guard';
import { Department } from '@/types';
import ArchivedOrdersClient from './ArchivedOrdersClient';

export default async function ArchivedOrdersPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  const auth = await verifyDepartmentAuth({
    requiredDepartment: Department.ORDERS,
    requiredPermission: 'orders:read',
  });

  if (auth.authorized) {
    return <ArchivedOrdersClient />;
  }

  redirect('/admin?error=unauthorized');
}
