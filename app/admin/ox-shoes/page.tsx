import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { verifyDepartmentAuth } from '@/lib/auth-guard';
import { Department } from '@/types';
import OxShoesAdminClient from './OxShoesAdminClient';

export default async function OxShoesAdminPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  const auth = await verifyDepartmentAuth({
    requiredDepartment: Department.INVENTORY,
    requiredPermission: 'products:read',
  });

  if (auth.authorized) {
    return <OxShoesAdminClient />;
  }

  redirect('/admin?error=unauthorized');
}
