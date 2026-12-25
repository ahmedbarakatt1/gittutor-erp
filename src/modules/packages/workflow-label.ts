import type { PackageDetail } from './queries';

// This is a display facet, never a new purchase state or a balance adjustment.
export function packageWorkflowLabel({ package: purchase, renewal_page }: Pick<PackageDetail, 'package' | 'renewal_page'>) {
  return renewal_page.items.some(edge => edge.source_package_id === purchase.package_purchase_id &&
    edge.target_package_id !== purchase.package_purchase_id) ? 'renewed' : null;
}
