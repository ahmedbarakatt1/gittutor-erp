import { redirect } from 'next/navigation';
import { requireAccount } from '@/server/auth';

// Retain old bookmarks without exposing a second reporting workspace.
export default async function LegacyCampaignsPage() {
  await requireAccount('admin');
  redirect('/admin/finance#marketing-budget');
}
